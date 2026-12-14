import type { Hono } from "hono";
import {
  CASH_FLOW_INCLUSIONS,
  type ActivityBoundsResponse,
  type InvoiceMatchingRule,
  type InvoiceTransactionPreference,
} from "@taiwan-fin-hub/shared";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import type { AppBindings } from "../../platform/env";
import { honoFactory } from "../../platform/hono";
import { jsonError, parseKeysetPagination } from "../../platform/http";
import {
  monthRangeQuerySchema,
  resolveMonthDateRange,
} from "../../platform/month-range";
import { validationHook } from "../../platform/validation";
import { activitySearchCursorSchema, searchActivity } from "./search-service";
import {
  deleteInvoiceMatchingRule,
  findEarliestActivityMonth,
  listInvoiceMatchingRules,
  listInvoiceTransactionPreferences,
} from "./repository";
import {
  keepInvoiceSeparate,
  InvalidMappingRuleError,
  linkInvoiceToTransaction,
  MappingDateMismatchError,
  MappingInvoiceNotFoundError,
  MappingTransactionNotExpenseError,
  MappingTransactionNotFoundError,
  MappingTransactionUnavailableError,
} from "./service";

const searchAmount = z
  .string()
  .trim()
  .min(1)
  .pipe(z.coerce.number<string>().nonnegative())
  .optional();

const mappingSchema = z.object({
  transactionId: z.string().trim().min(1),
  summaryPrefix: z.string().trim().min(1).max(200).optional(),
});

export const activityRoutes = honoFactory.createApp();
registerActivityRoutes(activityRoutes);
activityRoutes.onError((error) => mappingError(error));

function registerActivityRoutes(api: Hono<AppBindings>) {
  api.get("/activity/bounds", async (c) =>
    c.json({
      earliestMonth: await findEarliestActivityMonth(c.env.DB),
    } satisfies ActivityBoundsResponse),
  );
  api.get("/activity/invoice-matching-rules", async (c) =>
    c.json(
      (await listInvoiceMatchingRules(
        c.env.DB,
      )) satisfies InvoiceMatchingRule[],
    ),
  );
  api.delete("/activity/invoice-matching-rules/:id", async (c) => {
    await deleteInvoiceMatchingRule(c.env.DB, c.req.param("id"));
    return c.json({ ok: true });
  });
  api.get(
    "/activity/search",
    zValidator(
      "query",
      z
        .object({
          q: z.string().trim().max(200).default(""),
          minAmount: searchAmount,
          maxAmount: searchAmount,
          cashFlowInclusion: z.enum(CASH_FLOW_INCLUSIONS).optional(),
          from: z.string().date().optional(),
          to: z.string().date().optional(),
          source: z
            .enum(["all", "bank", "card", "invoice", "manual"])
            .optional(),
          flow: z.enum(["all", "income", "expense"]).optional(),
          category: z.string().max(100).optional(),
        })
        .refine(
          (value) =>
            Boolean(value.q) ||
            value.minAmount != null ||
            value.maxAmount != null,
          "Missing search criteria.",
        )
        .refine(
          (value) =>
            value.minAmount == null ||
            value.maxAmount == null ||
            value.minAmount <= value.maxAmount,
          "Invalid amount range.",
        )
        .refine(
          (value) => !value.from || !value.to || value.from <= value.to,
          "Invalid date range.",
        ),
      validationHook("INVALID_REQUEST", "Invalid activity search."),
    ),
    async (c) => {
      const { cursor } = parseKeysetPagination(
        c.req.query(),
        activitySearchCursorSchema,
        30,
      );
      return c.json(
        await searchActivity(c.env.DB, c.req.valid("query"), cursor),
      );
    },
  );

  api.get(
    "/activity/invoice-mappings",
    zValidator(
      "query",
      monthRangeQuerySchema,
      validationHook("INVALID_REQUEST", "Invalid month range."),
    ),
    async (c) =>
      c.json(
        (await listInvoiceTransactionPreferences(
          c.env.DB,
          resolveMonthDateRange(c.req.valid("query")),
        )) satisfies InvoiceTransactionPreference[],
      ),
  );

  api.put(
    "/activity/invoice-mappings/:invoiceId",
    zValidator(
      "json",
      mappingSchema,
      validationHook("INVALID_REQUEST", "Invoice mapping is invalid."),
    ),
    async (c) =>
      c.json(
        (await linkInvoiceToTransaction(
          c.env.DB,
          c.req.param("invoiceId"),
          c.req.valid("json").transactionId,
          c.req.valid("json").summaryPrefix,
        )) satisfies InvoiceTransactionPreference,
      ),
  );

  api.delete("/activity/invoice-mappings/:invoiceId", async (c) =>
    c.json(
      (await keepInvoiceSeparate(
        c.env.DB,
        c.req.param("invoiceId"),
      )) satisfies InvoiceTransactionPreference,
    ),
  );
}

function mappingError(error: unknown) {
  if (error instanceof InvalidMappingRuleError)
    return jsonError(
      "INVALID_REQUEST",
      "Invalid invoice matching rule for this pair.",
      400,
    );
  if (error instanceof MappingInvoiceNotFoundError)
    return jsonError("INVOICE_NOT_FOUND", "Invoice was not found.", 404);
  if (error instanceof MappingTransactionNotFoundError)
    return jsonError(
      "BANK_TRANSACTION_NOT_FOUND",
      "Bank transaction was not found.",
      404,
    );
  if (error instanceof MappingTransactionUnavailableError)
    return jsonError(
      "BANK_TRANSACTION_ALREADY_MAPPED",
      "Bank transaction is already mapped to another invoice.",
      409,
    );
  if (error instanceof MappingDateMismatchError)
    return jsonError(
      "MAPPING_DATE_MISMATCH",
      "Bank transaction must be on the invoice date, or from 14 days before to 45 days after it with the same amount.",
      400,
    );
  if (error instanceof MappingTransactionNotExpenseError)
    return jsonError(
      "MAPPING_TRANSACTION_NOT_EXPENSE",
      "Only TWD expense transactions can be mapped to an invoice.",
      400,
    );
  throw error;
}
