import {
  connectorCatalog,
  type ConnectorId,
  type ConnectorCatalogEntry,
} from "./connector-catalog";

export const BANK_SYNC_ITEMS = [
  "deposit",
  "foreign",
  "credit",
  "loan",
] as const;
export type BankSyncItem = (typeof BANK_SYNC_ITEMS)[number];
export const bankItemLabel: Record<BankSyncItem, string> = {
  deposit: "存款",
  foreign: "外幣存款",
  credit: "信用卡",
  loan: "貸款",
};

export function bankSyncItems(id: ConnectorId): BankSyncItem[] {
  const source: ConnectorCatalogEntry = connectorCatalog[id];
  if (!source.bankCode && id !== "nextbank") return [];
  const items: BankSyncItem[] = ["deposit"];
  if (
    [
      "esun",
      "cathaybk",
      "sinopac",
      "taishin",
      "ctbc",
      "skbank",
      "fubon",
      "feib",
      "ubot",
      "chb",
    ].includes(id)
  )
    items.push("foreign");
  if (source.capabilities.includes("credit_card_bill")) items.push("credit");
  if (source.capabilities.includes("loan")) items.push("loan");
  return items;
}
export function parseDisabledItems(raw: string): BankSyncItem[] {
  const values: unknown = JSON.parse(raw);
  return BANK_SYNC_ITEMS.filter(
    (item) => Array.isArray(values) && values.includes(item),
  );
}
