export type CardAuthorizationCandidate = {
  id: string;
  sourceId: string;
  accountId: string;
  cardId: string | undefined;
  authorizedAt: string | null;
  amount: number;
  currency: string;
  authorizationId?: string;
};

export type CardAuthorizationLink = {
  id: string;
  posted: string;
  authorizedAt: string | null;
};

export function cardPurchaseDay(value: string | null) {
  if (!value) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) &&
      new Date(timestamp).toISOString().slice(0, 10) === value
      ? value
      : undefined;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp)
    ? new Date(timestamp + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
    : undefined;
}

export function cardAuthorizationMatchKey(row: CardAuthorizationCandidate) {
  const day = cardPurchaseDay(row.authorizedAt);
  if (
    !row.accountId ||
    !row.cardId ||
    !day ||
    !row.currency ||
    !Number.isFinite(row.amount) ||
    row.amount === 0
  )
    return undefined;
  return JSON.stringify([
    row.accountId,
    row.cardId,
    day,
    row.currency,
    row.amount,
  ]);
}

function compatibleAuthorizationIds(
  authorization: CardAuthorizationCandidate,
  detail: CardAuthorizationCandidate,
) {
  return (
    !authorization.authorizationId ||
    !detail.authorizationId ||
    authorization.authorizationId === detail.authorizationId
  );
}

/** 預授權後才請款（網購出貨、飯店等）時，明細消費日可晚於授權日的最多天數。 */
export const CARD_AUTHORIZATION_CROSS_DAY_MAX_DAYS = 7;

/** 明細消費日是實際消費日，可早於台灣時區授權日的最多天數（海外特店時區、離線後補授權）。 */
export const CARD_AUTHORIZATION_EARLY_DETAIL_MAX_DAYS = 1;

// Pre-authorized purchases are captured days later, so the detail's purchase
// day follows the authorization. The detail is dated on the actual purchase
// day, which can precede the authorization's Taiwan day (overseas merchant time
// zones, offline terminals). Callers run this after every same-day pass; it
// only pairs an authorization and a detail that are each other's sole
// candidate. The authorization clock belongs to another day, so the link
// carries none and the detail keeps its own date.
export function matchCrossDayCardAuthorizations<
  T extends CardAuthorizationCandidate,
>(
  authorizations: readonly T[],
  details: readonly T[],
  sameDayLinks: readonly CardAuthorizationLink[] = [],
): CardAuthorizationLink[] {
  const linked = new Set(
    sameDayLinks.flatMap((link) => [link.id, link.posted]),
  );
  const dayNumber = (row: T) =>
    Date.parse(cardPurchaseDay(row.authorizedAt)!) / 86_400_000;
  const eligible = (row: T) =>
    !linked.has(row.id) && cardAuthorizationMatchKey(row) !== undefined;
  const openAuthorizations = authorizations.filter(eligible);
  const openDetails = details.filter(eligible);
  const pairable = (authorization: T, detail: T) => {
    const gap = dayNumber(detail) - dayNumber(authorization);
    return (
      gap !== 0 &&
      gap >= -CARD_AUTHORIZATION_EARLY_DETAIL_MAX_DAYS &&
      gap <= CARD_AUTHORIZATION_CROSS_DAY_MAX_DAYS &&
      authorization.accountId === detail.accountId &&
      authorization.cardId === detail.cardId &&
      authorization.currency === detail.currency &&
      authorization.amount === detail.amount &&
      compatibleAuthorizationIds(authorization, detail)
    );
  };
  return openAuthorizations.flatMap((authorization) => {
    const candidates = openDetails.filter((detail) =>
      pairable(authorization, detail),
    );
    if (candidates.length !== 1) return [];
    const detail = candidates[0]!;
    return openAuthorizations.filter((other) => pairable(other, detail))
      .length === 1
      ? [{ id: authorization.id, posted: detail.id, authorizedAt: null }]
      : [];
  });
}

// Callers exclude established links and normalize the source's card identity.
// Allocate each detail once; a partial group leaves the remaining rows visible.
export function matchCardAuthorizations<T extends CardAuthorizationCandidate>(
  authorizations: readonly T[],
  details: readonly T[],
  options: {
    matchesReference?: (authorization: T, detail: T) => boolean;
  } = {},
): CardAuthorizationLink[] {
  const orderedDetails = [...details].sort((left, right) =>
    left.sourceId.localeCompare(right.sourceId),
  );
  const orderedAuthorizations = [...authorizations].sort(
    (left, right) =>
      (Date.parse(
        left.authorizedAt?.length === 10
          ? `${left.authorizedAt}T00:00:00+08:00`
          : (left.authorizedAt ?? ""),
      ) || 0) -
        (Date.parse(
          right.authorizedAt?.length === 10
            ? `${right.authorizedAt}T00:00:00+08:00`
            : (right.authorizedAt ?? ""),
        ) || 0) || left.sourceId.localeCompare(right.sourceId),
  );
  const usedAuthorizations = new Set<string>();
  const usedDetails = new Set<string>();
  const links: CardAuthorizationLink[] = [];
  const link = (authorization: T, detail: T) => {
    usedAuthorizations.add(authorization.id);
    usedDetails.add(detail.id);
    links.push({
      id: authorization.id,
      posted: detail.id,
      authorizedAt: authorization.authorizedAt,
    });
  };

  // A bank's reliable reference takes precedence over amount-based allocation.
  // A non-unique reference alone cannot establish the identity of a purchase.
  if (options.matchesReference) {
    const candidates = orderedAuthorizations.map((authorization) =>
      orderedDetails.filter(
        (detail) =>
          compatibleAuthorizationIds(authorization, detail) &&
          options.matchesReference!(authorization, detail),
      ),
    );
    orderedAuthorizations.forEach((authorization, index) => {
      const matches = candidates[index]!;
      if (matches.length !== 1) return;
      const detail = matches[0]!;
      if (candidates.filter((group) => group.includes(detail)).length === 1)
        link(authorization, detail);
    });
  }

  const available = new Map<string, T[]>();
  for (const row of orderedDetails) {
    if (usedDetails.has(row.id)) continue;
    const key = cardAuthorizationMatchKey(row);
    if (!key) continue;
    const group = available.get(key) ?? [];
    group.push(row);
    available.set(key, group);
  }
  for (const authorization of orderedAuthorizations) {
    if (usedAuthorizations.has(authorization.id)) continue;
    const key = cardAuthorizationMatchKey(authorization);
    const group = key ? available.get(key) : undefined;
    const index =
      group?.findIndex(
        (detail) =>
          !usedDetails.has(detail.id) &&
          compatibleAuthorizationIds(authorization, detail),
      ) ?? -1;
    if (group && index >= 0) link(authorization, group.splice(index, 1)[0]!);
  }
  return links;
}
