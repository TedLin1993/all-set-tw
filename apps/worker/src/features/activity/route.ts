import {
  createManualRecurring,
  decideRecurringPeriod,
  getRecurringExpenses,
} from "./recurring-service";
import type { Hono } from "hono";
import {
  RECURRING_INTERVALS,
  RECURRING_KINDS,
  CASH_FLOW_INCLUSIONS,
  type ActivityBoundsResponse,
  type RecurringPreferences,
  type RecurringPreferenceUpdate,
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
  listRecurringPreferences,
  saveRecurringPreference,
  saveManualRecurring,
  deleteManualRecurring,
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

// 與前端偵測鍵一致，只有同商家多方案才會在 JSON 陣列後附上金額。
const recurringKey = z
  .string()
  .max(2048)
  .transform((key, ctx) => {
    const base = key.slice(0, key.lastIndexOf("]") + 1);
    const suffix = key.slice(base.length);
    let fields: unknown;
    try {
      fields = JSON.parse(base);
    } catch {
      fields = null;
    }
    const tuple = z
      .tuple([z.string().min(1), z.string().min(1), z.string().min(1)])
      .safeParse(fields);
    if (
      !tuple.success ||
      JSON.stringify(tuple.data) !== base ||
      (suffix && !/^:\d+(?:\.\d+)?$/.test(suffix))
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Invalid recurring expense key",
      });
      return z.NEVER;
    }
    return { key, accountId: tuple.data[0] };
  });
const recurringFields = {
  name: z.string().trim().min(1).max(80),
  amount: z.number().positive().max(Number.MAX_SAFE_INTEGER),
  kind: z.enum(RECURRING_KINDS),
  interval: z.literal(RECURRING_INTERVALS),
  next: z.iso.date(),
};
const manualSchema = z.strictObject({
  ...recurringFields,
  accountId: z.string().min(1).nullable(),
});
const manualValidation = validationHook(
  "INVALID_REQUEST",
  "Invalid recurring expense.",
);
const manualBody = zValidator("json", manualSchema, manualValidation);
const createBody = zValidator(
  "json",
  manualSchema.extend({ transactionId: z.string().min(1).optional() }),
  manualValidation,
);
const recurringUpdate = z.strictObject({
  key: recurringKey,
  changes: z
    .strictObject({
      name: recurringFields.name.nullish(),
      kind: recurringFields.kind.nullish(),
      manualId: z.uuid().nullish(),
      distinctId: z.uuid().nullish(),
      excluded: z.boolean().optional(),
      cancelledAt: z.iso.date().nullable().optional(),
    })
    .refine((value) => Object.keys(value).length > 0),
  onlyIfMissing: z.boolean().optional(),
});
export const activityRoutes = honoFactory.createApp();
registerActivityRoutes(activityRoutes);
activityRoutes.onError((error) => mappingError(error));

function registerActivityRoutes(api: Hono<AppBindings>) {
  api.post(
    "/activity/recurring-expenses/period",
    zValidator(
      "json",
      z.strictObject({
        key: z.string().min(1).max(2048),
        due: z.iso.date(),
        transactionId: z.string().min(1),
        decisionId: z.int().positive().optional(),
        undo: z.boolean().optional(),
      }),
      manualValidation,
    ),
    async (c) =>
      (await decideRecurringPeriod(c.env.DB, c.req.valid("json")))
        ? c.json({ ok: true })
        : jsonError(
            "INVALID_REQUEST",
            "Invalid recurring period or transaction.",
            400,
          ),
  );
  api.post("/activity/recurring-expenses/manual", createBody, async (c) => {
    const id = await createManualRecurring(c.env.DB, c.req.valid("json"));
    return id
      ? c.json({ id })
      : jsonError(
          "INVALID_REQUEST",
          "Invalid or already linked transaction.",
          400,
        );
  });
  api.put("/activity/recurring-expenses/manual/:id", manualBody, async (c) => {
    const id = await saveManualRecurring(
      c.env.DB,
      c.req.valid("json"),
      c.req.param("id"),
    );
    return id
      ? c.json({ id })
      : jsonError("INVALID_REQUEST", "Unknown recurring expense.", 400);
  });
  api.delete("/activity/recurring-expenses/manual/:id", async (c) => {
    await deleteManualRecurring(c.env.DB, c.req.param("id"));
    return c.json({ ok: true });
  });
  api.get("/activity/recurring-expenses", async (c) =>
    c.json(await getRecurringExpenses(c.env.DB)),
  );
  api.post("/activity/recurring-expenses/analyze", async (c) =>
    c.json(await getRecurringExpenses(c.env.DB, true)),
  );
  api.get("/activity/recurring-preferences", async (c) =>
    c.json(
      (await listRecurringPreferences(c.env.DB)) satisfies RecurringPreferences,
    ),
  );
  api.patch(
    "/activity/recurring-preferences",
    zValidator(
      "json",
      recurringUpdate,
      validationHook(
        "INVALID_REQUEST",
        "Invalid recurring expense preference.",
      ),
    ),
    async (c) => {
      const {
        key: { key, accountId },
        changes,
        onlyIfMissing,
      } = c.req.valid("json");
      await saveRecurringPreference(c.env.DB, accountId, {
        key,
        changes,
        onlyIfMissing,
      } satisfies RecurringPreferenceUpdate);
      return c.json({ ok: true });
    },
  );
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
          recurringOnly: z.literal("1").optional(),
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
            value.recurringOnly === "1" ||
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
