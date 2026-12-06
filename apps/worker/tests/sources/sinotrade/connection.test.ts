import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createTestD1 } from "../../helpers/d1";
import { getConnectorSettings } from "../../../src/db";
import {
  getConnectorSettingsView,
  updateConnectorSettings,
} from "../../../src/features/connectors/service";
import { decryptJson } from "../../../src/platform/crypto";
import type { Env } from "../../../src/platform/env";
import {
  startSinotradeConnection,
  finishSinotradeConnection,
  cancelSinotradeConnection,
  readSinotradeConnectionStatus,
  verifySinotradeConnection,
} from "../../../src/sources/sinotrade/sync";
import {
  SinotradeLoginExpiredError,
  type SinotradeConfig,
} from "../../../src/sources/sinotrade/session-protocol";
import { SinotradeServiceSuspendedError } from "../../../src/sources/sinotrade/protocol";
import { withManualChallengeLock } from "../../../src/features/sync/manual-challenge";

const mocked = vi.hoisted(() => ({
  prepare: vi.fn(),
  complete: vi.fn(),
  close: vi.fn(),
  read: vi.fn(),
  verify: vi.fn(),
  capture: vi.fn(),
}));
vi.mock("../../../src/sources/sinotrade/connector", () => ({
  prepareSinotradeLogin: mocked.prepare,
  completeSinotradeLogin: mocked.complete,
  closeSinotradeLogin: mocked.close,
  readSinotradeLoginChallenge: mocked.read,
  verifySinotradeLogin: mocked.verify,
  captureSinotradeIssuedState: mocked.capture,
  fetchSinotradeSnapshot: vi.fn(),
}));
const key = "synthetic-connection-key";
const credentials = { userId: "A000000000", password: "fixture-password" };
const fixtureState = {
  cookies: [
    {
      name: "ASP.NET_SessionId",
      value: "fixture-cookie",
      domain: ".sinotrade.com.tw",
      path: "/",
    },
  ],
  localStorage: { newweb_token: "fixture-token" },
  capturedAt: "2027-01-01T00:00:00.000Z",
};
const birthday = {
  step: "birthday",
  fields: [{ key: "birthday", label: "生日", hint: "西元 YYYYMMDD" }],
  actions: ["request_otp"],
};
const ready = { step: "ready", fields: [], actions: [] };
const prepared = () => ({
  platform: "newweb",
  browserSessionId: "fixture-browser",
  challenge: birthday,
  expiresAt: new Date(Date.now() + 300_000).toISOString(),
});

describe("證券原生驗證的敏感狀態生命週期（隔離 D1）", () => {
  let harness: Awaited<ReturnType<typeof createTestD1>>;
  let env: Env;
  beforeAll(async () => {
    harness = await createTestD1();
    env = { DB: harness.binding, CONFIG_ENCRYPTION_KEY: key } as Env;
  }, 60_000);
  beforeEach(async () => {
    vi.resetAllMocks();
    await env.DB.prepare(
      "DELETE FROM connector_settings WHERE connector_id = 'sinotrade'",
    ).run();
    await updateConnectorSettings(env, "sinotrade", credentials);
    mocked.prepare.mockResolvedValue(prepared());
  });
  afterAll(async () => {
    await harness?.mf.dispose();
  });
  const stored = async () =>
    decryptJson<SinotradeConfig>(
      (await getConnectorSettings(env.DB, "sinotrade"))!.encrypted_config,
      key,
    );

  it("重整只讀狀態，不寄 OTP；生日與 OTP 不寫設定，取消後保留帳密", async () => {
    expect(await startSinotradeConnection(env, "newweb")).toMatchObject({
      status: "verification_required",
      challenge: birthday,
    });
    const before = await getConnectorSettings(env.DB, "sinotrade");
    mocked.read.mockResolvedValue(birthday);
    expect(await readSinotradeConnectionStatus(env)).toMatchObject({
      challenge: birthday,
    });
    expect(mocked.verify).not.toHaveBeenCalled();
    mocked.verify.mockResolvedValue({
      step: "otp",
      fields: [{ key: "otp", label: "驗證碼" }],
      actions: ["verify_otp"],
    });
    await verifySinotradeConnection(env, {
      action: "request_otp",
      values: { birthday: "19990101" },
    });
    expect(mocked.verify).toHaveBeenCalledOnce();
    mocked.verify.mockResolvedValue(ready);
    expect(
      await verifySinotradeConnection(env, {
        action: "verify_otp",
        values: { otp: "123456" },
      }),
    ).toMatchObject({ challenge: ready });
    expect(await getConnectorSettings(env.DB, "sinotrade")).toEqual(before);
    expect(JSON.stringify(await stored())).not.toMatch(
      /19990101|123456|birthday|otp/,
    );
    expect(
      JSON.stringify(await getConnectorSettingsView(env, "sinotrade")),
    ).not.toMatch(
      /fixture-browser|fixture-password|A000000000|19990101|123456/,
    );
    await cancelSinotradeConnection(env);
    expect(await stored()).toEqual(credentials);
  });

  it("接續第二平台前不顯示完整連線，完成或逾時不清掉帳密與已完成狀態", async () => {
    await startSinotradeConnection(env, "newweb");
    mocked.complete.mockResolvedValueOnce({
      webState: { newweb: fixtureState },
      pending: { ...prepared(), platform: "savings" },
    });
    expect(await finishSinotradeConnection(env)).toMatchObject({
      status: "verification_required",
      platform: "savings",
      challenge: birthday,
    });
    expect(await getConnectorSettingsView(env, "sinotrade")).toMatchObject({
      sessionAvailable: false,
      verificationPending: true,
      sinotradePlatforms: { newweb: true, savings: false },
    });
    mocked.complete.mockRejectedValueOnce(new SinotradeLoginExpiredError());
    await expect(finishSinotradeConnection(env)).rejects.toThrow(/逾時/);
    expect(await stored()).toEqual({
      ...credentials,
      webState: { newweb: fixtureState },
    });
    await startSinotradeConnection(env, "newweb");
    const webState = {
      newweb: fixtureState,
      savings: { ...fixtureState, localStorage: {} },
    };
    mocked.complete.mockResolvedValueOnce({ webState });
    expect(await finishSinotradeConnection(env)).toEqual({
      status: "connected",
      success: true,
    });
    expect(await stored()).toEqual({ ...credentials, webState });
    expect(await getConnectorSettingsView(env, "sinotrade")).toMatchObject({
      sessionAvailable: true,
      verificationPending: false,
    });
  });

  it.each(["status", "verify"] as const)(
    "%s 遇到已逾時的驗證時立即關閉官方 Browser 並清除 pending reference，保留帳密",
    async (route) => {
      await startSinotradeConnection(env, "newweb");
      mocked.read.mockRejectedValueOnce(new SinotradeLoginExpiredError());
      mocked.verify.mockRejectedValueOnce(new SinotradeLoginExpiredError());
      await expect(
        route === "status"
          ? readSinotradeConnectionStatus(env)
          : verifySinotradeConnection(env, {
              action: "verify_otp",
              values: { otp: "123456" },
            }),
      ).rejects.toThrow(/逾時/);
      expect(mocked.close).toHaveBeenCalledOnce();
      expect(mocked.close).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ browserSessionId: "fixture-browser" }),
      );
      expect(await stored()).toEqual(credentials);
      // Cleanup is best effort: the expiry is still what the user sees.
      await startSinotradeConnection(env, "newweb");
      mocked.close.mockRejectedValueOnce(new Error("fixture cleanup failure"));
      mocked.read.mockRejectedValueOnce(new SinotradeLoginExpiredError());
      mocked.verify.mockRejectedValueOnce(new SinotradeLoginExpiredError());
      await expect(
        route === "status"
          ? readSinotradeConnectionStatus(env)
          : verifySinotradeConnection(env, {
              action: "verify_otp",
              values: { otp: "123456" },
            }),
      ).rejects.toThrow(/逾時/);
    },
  );

  it("驗證失敗不自動重送，也不更動保存的帳密與 pending reference", async () => {
    await startSinotradeConnection(env, "newweb");
    const before = await stored();
    mocked.verify.mockRejectedValueOnce(
      new Error("fixture verification failure"),
    );
    await expect(
      verifySinotradeConnection(env, {
        action: "verify_otp",
        values: { otp: "123456" },
      }),
    ).rejects.toThrow("fixture verification failure");
    expect(mocked.verify).toHaveBeenCalledOnce();
    expect(await stored()).toEqual(before);
  });

  it("同意條款後立即保存已簽發的憑證（未驗證），取消後仍保留，保存失敗不影響驗證結果", async () => {
    const issued = { ...fixtureState, localStorage: { TWCACertIdxRef: "{}" } };
    const acceptTerms = {
      action: "accept_terms",
      values: { agreement: "true" },
    } as const;
    await startSinotradeConnection(env, "newweb");
    mocked.verify.mockResolvedValue(ready);
    mocked.capture.mockResolvedValueOnce(issued);
    expect(await verifySinotradeConnection(env, acceptTerms)).toMatchObject({
      challenge: ready,
    });
    const remembered = { newweb: { ...issued, authenticated: false } };
    expect((await stored()).webState).toEqual(remembered);
    // Remembered, but not connected until connect/complete verifies the platform.
    expect(await getConnectorSettingsView(env, "sinotrade")).toMatchObject({
      sessionAvailable: false,
      verificationPending: true,
      sinotradePlatforms: { newweb: false, savings: false },
    });
    await cancelSinotradeConnection(env);
    expect((await stored()).webState).toEqual(remembered);

    await startSinotradeConnection(env, "newweb");
    const before = await stored();
    mocked.capture.mockRejectedValueOnce(new Error("fixture capture failure"));
    expect(await verifySinotradeConnection(env, acceptTerms)).toMatchObject({
      challenge: ready,
    });
    expect(await stored()).toEqual(before);

    // Before the certificate is issued there is nothing to remember.
    mocked.verify.mockResolvedValue({ step: "otp", fields: [], actions: [] });
    await verifySinotradeConnection(env, {
      action: "request_otp",
      values: { otpChannel: "1" },
    });
    expect(mocked.capture).toHaveBeenCalledTimes(2);
  });

  it("開啟登入期間設定已更新時關閉新 session，不覆蓋新設定", async () => {
    mocked.prepare.mockImplementationOnce(async () => {
      await env.DB.prepare(
        "UPDATE connector_settings SET updated_at = 'changed' WHERE connector_id = 'sinotrade'",
      ).run();
      return prepared();
    });
    await expect(startSinotradeConnection(env, "newweb")).rejects.toThrow(
      /設定已變更/,
    );
    expect(mocked.close).toHaveBeenCalledWith(undefined, {
      browserSessionId: "fixture-browser",
    });
    expect(await stored()).toEqual(credentials);
  });

  it("前置連線與驗證碼取得失敗會更新 last_run_at 並保留既有 needs_user_action 保護，取消驗證不改寫", async () => {
    const readJob = (connectorId: string) =>
      env.DB.prepare(
        "SELECT last_run_at, last_status, last_error, last_error_code, next_run_at FROM sync_jobs WHERE id = ?",
      )
        .bind(`${connectorId}:all`)
        .first<{
          last_run_at: string | null;
          last_status: string | null;
          last_error: string | null;
          last_error_code: string | null;
          next_run_at: string;
        }>();

    // 1. 原本停在 needs_user_action（過去的 next_run_at）：遇到官方暫停服務時更新嘗試時間與原因，但維持 needs_user_action 與原驗證代碼不重啟排程。
    await env.DB.prepare(
      "UPDATE sync_jobs SET last_run_at = '2026-12-05T02:51:14.000Z', last_status = 'needs_user_action', last_error = 'old error', last_error_code = 'SINOTRADE_CONNECTION_REQUIRED', next_run_at = '2026-12-05T23:30:00.000Z' WHERE id = 'sinotrade:all'",
    ).run();
    mocked.prepare.mockRejectedValueOnce(new SinotradeServiceSuspendedError());
    await expect(
      startSinotradeConnection(env, "newweb"),
    ).rejects.toBeInstanceOf(SinotradeServiceSuspendedError);
    const afterSuspendedWhilePending = await readJob("sinotrade");
    expect(afterSuspendedWhilePending?.last_run_at).not.toBe(
      "2026-12-05T02:51:14.000Z",
    );
    expect(afterSuspendedWhilePending?.last_status).toBe("needs_user_action");
    expect(afterSuspendedWhilePending?.last_error).toContain("暫停服務");
    expect(afterSuspendedWhilePending?.last_error_code).toBe(
      "SINOTRADE_CONNECTION_REQUIRED",
    );
    expect(afterSuspendedWhilePending?.next_run_at).toBe(
      "2026-12-05T23:30:00.000Z",
    );

    // 2. 原本為正常狀態（success）：暫停服務改記為 failed，下次排程仍會自動重試。
    await env.DB.prepare(
      "UPDATE sync_jobs SET last_run_at = '2026-12-05T02:51:14.000Z', last_status = 'success', last_error = NULL, last_error_code = NULL WHERE id = 'sinotrade:all'",
    ).run();
    mocked.prepare.mockRejectedValueOnce(new SinotradeServiceSuspendedError());
    await expect(
      startSinotradeConnection(env, "newweb"),
    ).rejects.toBeInstanceOf(SinotradeServiceSuspendedError);
    const afterSuspendedWhileHealthy = await readJob("sinotrade");
    expect(afterSuspendedWhileHealthy?.last_status).toBe("failed");
    expect(afterSuspendedWhileHealthy?.last_run_at).not.toBe(
      "2026-12-05T02:51:14.000Z",
    );

    // 3. 取消驗證不算嘗試，失敗也不覆寫 last_run_at。
    const beforeCancel = await readJob("sinotrade");
    mocked.close.mockRejectedValueOnce(new Error("close failed"));
    await expect(cancelSinotradeConnection(env)).rejects.toThrow(
      "close failed",
    );
    expect(await readJob("sinotrade")).toEqual(beforeCancel);

    // 4. 其他驗證碼銀行的前置 challenge 失敗：原本為 MANUAL_CAPTCHA_REQUIRED 時保留代碼讓前端待處理入口不消失，
    //    原本為短效 OTP 時改記新代碼以免復活舊 OTP 倒數，原本正常時則記為 failed 並套用保底代碼。
    await env.DB.prepare(
      "UPDATE sync_jobs SET last_run_at = '2026-12-05T02:51:14.000Z', last_status = 'needs_user_action', last_error = 'old captcha error', last_error_code = 'MANUAL_CAPTCHA_REQUIRED' WHERE id = 'sinopac:all'",
    ).run();
    await expect(
      withManualChallengeLock(
        env,
        "sinopac",
        async () => {
          throw new Error("銀行暫時無法連線");
        },
        { fallbackErrorCode: "SINOPAC_CAPTCHA_FAILED" },
      ),
    ).rejects.toThrow("銀行暫時無法連線");
    const afterChallengeFailure = await readJob("sinopac");
    expect(afterChallengeFailure?.last_run_at).not.toBe(
      "2026-12-05T02:51:14.000Z",
    );
    expect(afterChallengeFailure?.last_status).toBe("needs_user_action");
    expect(afterChallengeFailure?.last_error).toBe("銀行暫時無法連線");
    expect(afterChallengeFailure?.last_error_code).toBe(
      "MANUAL_CAPTCHA_REQUIRED",
    );

    await env.DB.prepare(
      "UPDATE sync_jobs SET last_run_at = '2026-12-05T02:51:14.000Z', last_status = 'needs_user_action', last_error = 'old otp error', last_error_code = 'MEGABANK_SMS_OTP_REQUIRED' WHERE id = 'megabank:all'",
    ).run();
    await expect(
      withManualChallengeLock(
        env,
        "megabank",
        async () => {
          throw new Error("銀行暫時無法連線");
        },
        { fallbackErrorCode: "MEGABANK_CAPTCHA_FAILED" },
      ),
    ).rejects.toThrow("銀行暫時無法連線");
    const afterOtpChallengeFailure = await readJob("megabank");
    expect(afterOtpChallengeFailure?.last_status).toBe("needs_user_action");
    expect(afterOtpChallengeFailure?.last_error_code).toBe(
      "MEGABANK_CAPTCHA_FAILED",
    );

    await env.DB.prepare(
      "UPDATE sync_jobs SET last_run_at = '2026-12-05T02:51:14.000Z', last_status = 'success', last_error = NULL, last_error_code = NULL WHERE id = 'sinopac:all'",
    ).run();
    await expect(
      withManualChallengeLock(
        env,
        "sinopac",
        async () => {
          throw new Error("銀行暫時無法連線");
        },
        { fallbackErrorCode: "SINOPAC_CAPTCHA_FAILED" },
      ),
    ).rejects.toThrow("銀行暫時無法連線");
    const afterHealthyChallengeFailure = await readJob("sinopac");
    expect(afterHealthyChallengeFailure?.last_status).toBe("failed");
    expect(afterHealthyChallengeFailure?.last_error_code).toBe(
      "SINOPAC_CAPTCHA_FAILED",
    );
  });

  it("驗證或完成連線途中遇到官方暫停服務時，保留已簽發憑證或已完成平台、清理 pending 並更新嘗試時間", async () => {
    const issued = { ...fixtureState, localStorage: { TWCACertIdxRef: "{}" } };
    await startSinotradeConnection(env, "newweb");
    mocked.verify.mockRejectedValueOnce(new SinotradeServiceSuspendedError());
    mocked.capture.mockResolvedValueOnce(issued);
    await expect(
      verifySinotradeConnection(env, {
        action: "accept_terms",
        values: { agreement: "true" },
      }),
    ).rejects.toBeInstanceOf(SinotradeServiceSuspendedError);
    // 已簽發的憑證保留（authenticated: false），且 pending session 已清除、Browser 已關閉。
    expect(await stored()).toMatchObject({
      webState: { newweb: { ...issued, authenticated: false } },
    });
    expect((await stored()).browserSessionId).toBeUndefined();
    expect(mocked.close).toHaveBeenCalledOnce();

    // 第一個平台已完成，但第二個平台維護中：仍保存第一個平台狀態並清除 pending，再以暫停服務結案。
    await startSinotradeConnection(env, "newweb");
    const completedNewweb = { ...fixtureState, authenticated: true };
    mocked.complete.mockResolvedValueOnce({
      webState: { newweb: completedNewweb },
      suspended: new SinotradeServiceSuspendedError(
        "永豐證券豐存股系統維護中，請稍後再試。",
      ),
    });
    await expect(finishSinotradeConnection(env)).rejects.toThrow(
      /豐存股系統維護中/,
    );
    expect(await stored()).toMatchObject({
      webState: { newweb: completedNewweb },
    });
    expect((await stored()).browserSessionId).toBeUndefined();
    expect(await getConnectorSettingsView(env, "sinotrade")).toMatchObject({
      verificationPending: false,
      sinotradePlatforms: { newweb: true, savings: false },
    });
  });
});
