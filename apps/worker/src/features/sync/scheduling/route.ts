import { BANK_SYNC_ITEMS, bankSyncItems } from "@taiwan-fin-hub/shared";
import {
  isConnectorId,
  isSyncIntervalMinutes,
  type SyncJobResponse,
  type SyncScheduleResponse,
} from "@taiwan-fin-hub/shared";
import { zValidator } from "@hono/zod-validator";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppBindings } from "../../../platform/env";
import { honoFactory } from "../../../platform/hono";
import { jsonError } from "../../../platform/http";
import { validationHook } from "../../../platform/validation";
import {
  editSyncJob,
  getDefaultSyncSchedule,
  getSyncJobs,
  setDefaultSyncSchedule,
  SyncJobNotFoundError,
} from "./service";

const syncIntervalSchema = z
  .number()
  .int()
  .refine(isSyncIntervalMinutes, "Unsupported sync interval.");
const preferredTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const preferredWeekdaySchema = z.number().int().min(0).max(6);
const preferredWeekdaysSchema = z
  .array(preferredWeekdaySchema)
  .min(1)
  .max(7)
  .refine((days) => new Set(days).size === days.length, "Duplicate weekdays.")
  .transform((days) => [...days].sort((a, b) => a - b));
const syncScheduleUpdateSchema = z
  .object({
    intervalMinutes: syncIntervalSchema,
    preferredTime: preferredTimeSchema,
    preferredWeekday: preferredWeekdaySchema.optional(),
    preferredWeekdays: preferredWeekdaysSchema.optional(),
  })
  .refine(
    (data) =>
      data.preferredWeekdays !== undefined ||
      data.preferredWeekday !== undefined,
    "At least one weekday is required.",
  )
  .transform((data) => ({
    intervalMinutes: data.intervalMinutes,
    preferredTime: data.preferredTime,
    preferredWeekdays: data.preferredWeekdays ?? [data.preferredWeekday!],
  }));
const syncJobUpdateSchema = z
  .object({
    disabledBankItems: z.array(z.enum(BANK_SYNC_ITEMS)).max(4).optional(),
    enabled: z.boolean().optional(),
    nextRunAt: z.iso.datetime().optional(),
    intervalMinutes: syncIntervalSchema.optional(),
    preferredTime: preferredTimeSchema.optional(),
    preferredWeekday: preferredWeekdaySchema.optional(),
    preferredWeekdays: preferredWeekdaysSchema.optional(),
    scheduleMode: z.enum(["inherit", "custom"]).optional(),
  })
  .refine(
    (data) => Object.values(data).some((value) => value !== undefined),
    "At least one sync job setting is required.",
  );
const scheduledSyncScopeSchema = z.literal("all");
const syncJobParamSchema = z.object({
  connectorId: z.string(),
  scope: scheduledSyncScopeSchema,
});

export const syncScheduleRoutes = honoFactory.createApp();
registerSyncScheduleRoutes(syncScheduleRoutes);

function registerSyncScheduleRoutes(api: Hono<AppBindings>) {
  api.get("/sync-schedule", async (c) =>
    c.json(
      (await getDefaultSyncSchedule(c.env.DB)) satisfies SyncScheduleResponse,
    ),
  );

  api.put(
    "/sync-schedule",
    zValidator(
      "json",
      syncScheduleUpdateSchema,
      validationHook(
        "INVALID_REQUEST_BODY",
        "Sync schedule requires a supported interval and HH:mm time.",
      ),
    ),
    async (c) =>
      c.json(
        (await setDefaultSyncSchedule(
          c.env.DB,
          c.req.valid("json"),
        )) satisfies SyncScheduleResponse,
      ),
  );

  api.get("/sync-jobs", async (c) =>
    c.json((await getSyncJobs(c.env.DB)) satisfies SyncJobResponse[]),
  );

  api.patch(
    "/sync-jobs/:connectorId/:scope",
    zValidator(
      "param",
      syncJobParamSchema,
      validationHook(
        "SYNC_JOB_NOT_FOUND",
        "Scheduled sync scope is not supported.",
        404,
      ),
    ),
    zValidator(
      "json",
      syncJobUpdateSchema,
      validationHook(
        "INVALID_REQUEST_BODY",
        "Request body must include a valid sync job setting.",
      ),
    ),
    async (c) => {
      const { connectorId, scope } = c.req.valid("param");
      if (!isConnectorId(connectorId)) {
        return jsonError(
          "CONNECTOR_NOT_FOUND",
          "Connector id is not supported.",
          404,
        );
      }
      const items = c.req.valid("json").disabledBankItems;
      const supported = bankSyncItems(connectorId);
      if (
        items &&
        (new Set(items).size !== items.length ||
          items.some((i) => !supported.includes(i)) ||
          items.length >= supported.length)
      )
        return jsonError(
          "INVALID_REQUEST_BODY",
          "至少保留一個支援的同步項目。",
          400,
        );
      try {
        return c.json(
          await editSyncJob(c.env.DB, connectorId, scope, c.req.valid("json")),
        );
      } catch (error) {
        if (error instanceof SyncJobNotFoundError) {
          return jsonError(
            "SYNC_JOB_NOT_FOUND",
            "Sync job is not configured.",
            404,
          );
        }
        throw error;
      }
    },
  );
}
