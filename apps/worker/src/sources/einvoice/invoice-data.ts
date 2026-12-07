export function formatDate(date: Date) {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${yyyy}/${mm}/${dd}`;
}

export function currentPeriodIndex(date = new Date()) {
  return date.getFullYear() * 6 + Math.floor(date.getMonth() / 2);
}

export function periodFromIndex(index: number, now = new Date()) {
  const year = Math.floor(index / 6);
  const pair = index % 6;
  const startMonthIndex = pair * 2;
  const start = new Date(year, startMonthIndex, 1);
  const end = new Date(year, startMonthIndex + 2, 0);
  const boundedEnd = end.getTime() > now.getTime() ? now : end;

  return {
    endDate: formatDate(boundedEnd),
    label: `${year}/${String(startMonthIndex + 1).padStart(2, "0")}-${String(
      startMonthIndex + 2,
    ).padStart(2, "0")}`,
    startDate: formatDate(start),
  };
}
