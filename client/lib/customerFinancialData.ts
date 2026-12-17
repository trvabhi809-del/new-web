import * as XLSX from "@e965/xlsx";
import {
  collection,
  doc,
  getDocs,
  serverTimestamp,
  setDoc,
  Timestamp,
  writeBatch,
} from "firebase/firestore";
import { auth, db } from "@/firebase";

export type CustomerDivision = "GST" | "SAS" | "Hiring" | "3rd Party" | "Legacy" | "Ledger";
export type CustomerPaymentType = "RECEIPT" | "TDS" | "DISCOUNT" | "DAMAGE" | "RETURN";

export type CustomerProfile = {
  id: string;
  name: string;
  groupName: string;
  contactPerson: string;
  phone: string;
  salesPerson: string;
  remarks: string;
  sourceSheets: string[];
  manual?: boolean;
};

export type CustomerFinancialRecord = {
  id: string;
  customerId: string;
  customerName: string;
  groupName: string;
  financialYear: string;
  division: CustomerDivision;
  sourceSheet: string;
  rowNumber: number;
  recordType: "trip" | "hiring" | "opening" | "statement";
  isOpeningBalance: boolean;
  tripId: string;
  invoiceNo: string;
  tripDate: string;
  endDate: string;
  invoiceDate: string;
  workOrderNo: string;
  workOrderAmount: number;
  agingDays: number | null;
  bookedBy: string;
  salesPerson: string;
  contactPerson: string;
  phone: string;
  routeFrom: string;
  routeTo: string;
  site: string;
  material: string;
  vehicleNo: string;
  vehicleType: string;
  mode: string;
  thirdPartyName: string;
  billedAmount: number;
  openingBalance: number;
  sourceBalance: number | null;
  thirdPartyCost: number;
  dieselCost: number;
  tollCost: number;
  imprestCost: number;
  foodingCost: number;
  repairCost: number;
  remarks: string;
  status: string;
  columns: { label: string; value: string }[];
};

export type CustomerPayment = {
  id: string;
  importId?: string;
  customerId: string;
  recordId: string;
  financialYear: string;
  division: CustomerDivision;
  date: string;
  source: string;
  entryType: CustomerPaymentType;
  amount: number;
  sourceSheet: string;
  rowNumber: number;
  reference: string;
  createdAt?: string;
};

export type CustomerWorkbookSheet = {
  name: string;
  index: number;
  category: "trips" | "invoices" | "ledger" | "follow-up";
  rowCount: number;
};

export type CustomerWorkbookSnapshot = {
  customers: CustomerProfile[];
  records: CustomerFinancialRecord[];
  payments: CustomerPayment[];
};

export type CustomerWorkbookPreview = CustomerWorkbookSnapshot & {
  fileName: string;
  fileDigest: string;
  sheets: CustomerWorkbookSheet[];
};

export type CustomerWorkbookImport = {
  id: string;
  fileName: string;
  rowCount: number;
  customerCount: number;
  paymentCount: number;
  sheetNames: string[];
  importedAt: string;
};

type SheetConfig = {
  financialYear: string;
  division: CustomerDivision;
  kind: "financial" | "ledger" | "follow-up";
  includeInTotals: boolean;
};

const SHEETS = new Map<string, SheetConfig>([
  ["202224trips", { financialYear: "2022-24", division: "Legacy", kind: "financial", includeInTotals: true }],
  ["gst202425", { financialYear: "2024-25", division: "GST", kind: "financial", includeInTotals: true }],
  ["sas202425", { financialYear: "2024-25", division: "SAS", kind: "financial", includeInTotals: true }],
  ["gst202526", { financialYear: "2025-26", division: "GST", kind: "financial", includeInTotals: true }],
  ["sas202526", { financialYear: "2025-26", division: "SAS", kind: "financial", includeInTotals: true }],
  ["hiring202526", { financialYear: "2025-26", division: "Hiring", kind: "financial", includeInTotals: true }],
  ["3rdpartyfmapr24", { financialYear: "2024-25", division: "3rd Party", kind: "financial", includeInTotals: true }],
  ["duelist", { financialYear: "", division: "Ledger", kind: "follow-up", includeInTotals: false }],
  ["hemanth", { financialYear: "", division: "Ledger", kind: "ledger", includeInTotals: false }],
  ["kesav", { financialYear: "", division: "Ledger", kind: "ledger", includeInTotals: false }],
  ["premier", { financialYear: "", division: "Ledger", kind: "ledger", includeInTotals: false }],
  ["rk", { financialYear: "", division: "Ledger", kind: "ledger", includeInTotals: false }],
  ["hes", { financialYear: "", division: "Ledger", kind: "ledger", includeInTotals: false }],
  ["krishnamurtysir", { financialYear: "", division: "Ledger", kind: "ledger", includeInTotals: false }],
  ["ravindraconst", { financialYear: "", division: "Ledger", kind: "ledger", includeInTotals: false }],
  ["ravindraahmed", { financialYear: "", division: "Ledger", kind: "ledger", includeInTotals: false }],
  ["max", { financialYear: "", division: "Ledger", kind: "ledger", includeInTotals: false }],
]);

const BANK_GROUPS = new Map<string, string>([
  ["trvbank", "TRV Bank"],
  ["sasbank", "SAS Bank"],
  ["safeaxis", "Safe Axis"],
  ["safekotak", "Safe Kotak"],
  ["safesbi", "Safe SBI"],
  ["comaxis", "Com Axis"],
  ["siraxis", "Sir Axis"],
  ["cash", "Cash"],
  ["axis", "Axis"],
  ["kotak", "Kotak"],
  ["sbi", "SBI"],
  ["traccnt", "TR Account"],
]);

const normalizeHeader = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
const normalizeSheetName = (value: string) => normalizeHeader(value);
export const normalizeCustomerName = (value: string) => value.normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleUpperCase("en-IN");
const customerDocumentId = (name: string) => encodeURIComponent(normalizeCustomerName(name)).replace(/\./g, "%2E");

function cleanCell(value: unknown): string {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  return String(value ?? "").trim().replace(/^=\s*/, "");
}

function lastNonEmpty(values: readonly string[]): string {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    if (values[index]) return values[index];
  }
  return "";
}

function toAmount(value: unknown): number {
  const raw = cleanCell(value);
  if (!raw || raw === "-" || raw === "—") return 0;
  const negative = /^\(.*\)$/.test(raw);
  const numeric = Number(raw.replace(/[₹,\s()]/g, ""));
  return Number.isFinite(numeric) ? (negative ? -numeric : numeric) : 0;
}

function toDate(value: unknown): string {
  const raw = cleanCell(value);
  const match = raw.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/);
  if (!match) return raw;
  const [, day, month, rawYear] = match;
  const year = Number(rawYear) < 100 ? (Number(rawYear) >= 70 ? 1900 + Number(rawYear) : 2000 + Number(rawYear)) : Number(rawYear);
  return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
}

function aliasesFor(headers: readonly string[], aliases: readonly string[]): number[] {
  const matches: number[] = [];
  for (const alias of aliases) {
    headers.forEach((header, index) => {
      if (normalizeHeader(header) === alias && !matches.includes(index)) matches.push(index);
    });
  }
  return matches;
}

function firstValue(values: readonly string[], headers: readonly string[], aliases: readonly string[]): string {
  const index = aliasesFor(headers, aliases)[0];
  return index === undefined ? "" : values[index] ?? "";
}

function sumColumns(values: readonly string[], headers: readonly string[], aliases: readonly string[]): number {
  return aliasesFor(headers, aliases).reduce((sum, index) => sum + toAmount(values[index]), 0);
}

function bestHeaderRow(grid: readonly (readonly unknown[])[]): number {
  let bestIndex = -1;
  let bestScore = 0;
  const groups = [
    ["partyname", "customername", "customer", "company"],
    ["tripid", "tripno", "invoiceno", "invno"],
    ["invamount", "tripamt", "amount", "balance", "bal"],
    ["date", "invdate", "invoicedate", "enddate"],
    ["bookedby", "salesperson", "group", "vehicle", "vehno"],
    ["from", "to", "site", "description"],
  ];
  for (let rowIndex = 0; rowIndex < Math.min(grid.length, 30); rowIndex += 1) {
    const labels = grid[rowIndex].map((cell) => normalizeHeader(cleanCell(cell)));
    const score = groups.reduce((total, aliases) => total + (labels.some((label) => aliases.includes(label)) ? 1 : 0), 0);
    if (score > bestScore) {
      bestIndex = rowIndex;
      bestScore = score;
    }
  }
  return bestScore >= 2 ? bestIndex : -1;
}

function displayHeaders(headers: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return headers.map((header, index) => {
    const label = header || `Column ${index + 1}`;
    const count = (seen.get(label) ?? 0) + 1;
    seen.set(label, count);
    return count === 1 ? label : `${label} (${count})`;
  });
}

function paymentPairGroups(headers: readonly string[], parentRow: readonly unknown[]): { dateIndex: number; amountIndex: number; source: string; type: CustomerPaymentType }[] {
  const pairs: { dateIndex: number; amountIndex: number; source: string; type: CustomerPaymentType }[] = [];
  for (let index = 0; index < headers.length - 1; index += 1) {
    const dateHeader = normalizeHeader(headers[index]);
    const amountHeader = normalizeHeader(headers[index + 1]);
    if (!["date", "dt", "receiveddate"].includes(dateHeader) || !["amt", "amount"].includes(amountHeader)) continue;

    const directGroup = [cleanCell(parentRow[index]), cleanCell(parentRow[index + 1])].filter(Boolean);
    const parentGroup = directGroup.length
      ? directGroup.join(" ")
      : Array.from({ length: 3 }, (_, offset) => cleanCell(parentRow[index - offset - 1])).find(Boolean) ?? "";
    const groupKey = normalizeHeader(parentGroup);
    if (groupKey === "returntoparty" || groupKey === "returnparty") {
      pairs.push({ dateIndex: index, amountIndex: index + 1, source: "Return to party", type: "RETURN" });
      continue;
    }
    const source = BANK_GROUPS.get(groupKey);
    if (source) pairs.push({ dateIndex: index, amountIndex: index + 1, source, type: "RECEIPT" });
  }
  return pairs;
}

function deductionColumns(headers: readonly string[]): { index: number; type: CustomerPaymentType; source: string }[] {
  const columns: { index: number; type: CustomerPaymentType; source: string }[] = [];
  headers.forEach((header, index) => {
    const key = normalizeHeader(header);
    if (key === "tds") columns.push({ index, type: "TDS", source: "TDS" });
    if (key === "lossdisc" || key === "discount") columns.push({ index, type: "DISCOUNT", source: header.trim() });
    if (key === "damage") columns.push({ index, type: "DAMAGE", source: "Damage" });
    if (key === "returnamt") columns.push({ index, type: "RETURN", source: "Return amount" });
  });
  return columns;
}

function sheetConfig(name: string): SheetConfig | undefined {
  return SHEETS.get(normalizeSheetName(name));
}

export function getCustomerWorkbookSheetCategory(name: string): CustomerWorkbookSheet["category"] | undefined {
  const config = sheetConfig(name);
  if (!config) return undefined;
  if (config.kind === "follow-up") return "follow-up";
  if (config.kind === "ledger") return "ledger";
  return "trips";
}

function ensureCustomer(customers: Map<string, CustomerProfile>, name: string, sheetName: string): CustomerProfile | undefined {
  const normalizedName = normalizeCustomerName(name);
  if (!normalizedName) return undefined;
  const id = customerDocumentId(normalizedName);
  const existing = customers.get(id);
  if (existing) {
    if (!existing.sourceSheets.includes(sheetName)) existing.sourceSheets.push(sheetName);
    return existing;
  }
  const customer = { id, name: normalizedName, groupName: "", contactPerson: "", phone: "", salesPerson: "", remarks: "", sourceSheets: [sheetName] };
  customers.set(id, customer);
  return customer;
}

function applyCustomerDetails(
  customer: CustomerProfile,
  values: readonly string[],
  headers: readonly string[],
  sheetName: string,
) {
  const isDueList = normalizeSheetName(sheetName) === "duelist";
  const groupIndexes = aliasesFor(headers, ["group"]);
  const groupName = lastNonEmpty(groupIndexes.map((index) => values[index] ?? ""));
  customer.groupName ||= normalizeCustomerName(groupName);
  customer.contactPerson ||= firstValue(values, headers, ["contactperson", "contactname"]);
  customer.phone ||= firstValue(values, headers, ["contactno", "contactnumber", "phone", "mobileno", "mobno"]);
  const salesPerson = firstValue(values, headers, ["salesperson", "bookedby"]);
  if (salesPerson && (isDueList || !customer.salesPerson)) customer.salesPerson = salesPerson;
  const remarks = firstValue(values, headers, ["remarks", "remark", "comments", "comment"]);
  if (remarks && (isDueList || !customer.remarks)) customer.remarks = remarks;
}

function buildRecord(
  sheetName: string,
  sheetIndex: number,
  rowNumber: number,
  values: readonly string[],
  headers: readonly string[],
  config: SheetConfig,
  customer: CustomerProfile,
): CustomerFinancialRecord {
  const get = (...aliases: string[]) => firstValue(values, headers, aliases);
  const groupIndexes = aliasesFor(headers, ["group"]);
  const rowGroup = lastNonEmpty(groupIndexes.map((index) => values[index] ?? ""));
  const groupName = normalizeCustomerName(rowGroup || customer.groupName);
  const month = get("month").toLowerCase();
  const rawInvoiceNo = get("invoiceno", "invno", "invoicenumber");
  const status = get("status", "paymentstatus", "pending");
  const isOpeningBalance = month === "opening" || rawInvoiceNo.toLowerCase() === "opening" || status.toLowerCase() === "opening";
  const sourceBalance = get("balance", "bal");
  const amountAliases = config.division === "GST"
    ? ["invamount", "invoiceamount", "tripamt", "amount"]
    : config.division === "SAS"
      ? ["tripamt", "invamount", "invoiceamount", "amount"]
      : config.division === "Hiring"
        ? ["amount", "tripamt", "invamount"]
        : config.division === "3rd Party"
          ? ["invvalue", "partyamt", "amount", "tripamt"]
          : ["tripamt", "invamount", "invoiceamount", "amount", "actualfright", "actualfreight"];
  const billedAmount = isOpeningBalance ? 0 : toAmount(get(...amountAliases));
  const vehicleNo = get("vehno", "vehicleno", "vehiclenumber", "vehicle");
  const rowType: CustomerFinancialRecord["recordType"] = isOpeningBalance
    ? "opening"
    : config.kind === "ledger"
      ? "statement"
      : config.division === "Hiring"
        ? "hiring"
        : "trip";
  const columns = displayHeaders(headers).flatMap((label, index) => {
    const value = values[index] ?? "";
    return value ? [{ label, value }] : [];
  });

  return {
    id: `s${sheetIndex}_r${rowNumber}`,
    customerId: customer.id,
    customerName: customer.name,
    groupName,
    financialYear: config.financialYear,
    division: config.division,
    sourceSheet: sheetName,
    rowNumber,
    recordType: rowType,
    isOpeningBalance,
    tripId: get("tripid", "tripno", "tripsheetno"),
    invoiceNo: isOpeningBalance ? "" : rawInvoiceNo,
    tripDate: toDate(get("date", "tripdate")),
    endDate: toDate(get("enddate")),
    invoiceDate: toDate(get("invdate", "invoicedate")),
    workOrderNo: get("wono", "workorderno", "workordernumber"),
    workOrderAmount: toAmount(get("woamt", "workorderamount")),
    agingDays: get("aging") ? toAmount(get("aging")) : null,
    bookedBy: get("bookedby"),
    salesPerson: get("salesperson"),
    contactPerson: get("contactperson", "contactname"),
    phone: get("contactno", "contactnumber", "phone", "mobileno", "mobno"),
    routeFrom: get("from", "fromlocation"),
    routeTo: get("to", "tolocation"),
    site: get("site"),
    material: get("material", "description"),
    vehicleNo,
    vehicleType: get("vehicletype"),
    mode: get("direct3rd", "3rdirect", "mode", "billtype", "com"),
    thirdPartyName: get("3rdname", "thirdpartyname", "3rdpartyname"),
    billedAmount,
    openingBalance: isOpeningBalance ? toAmount(sourceBalance) : 0,
    sourceBalance: sourceBalance ? toAmount(sourceBalance) : null,
    thirdPartyCost: sumColumns(values, headers, ["3rdpartyamount", "3rdamt", "thirdpartyamount"]),
    dieselCost: sumColumns(values, headers, ["diesel", "hsd"]),
    tollCost: sumColumns(values, headers, ["toll", "tolls"]),
    imprestCost: sumColumns(values, headers, ["imprest"]),
    foodingCost: sumColumns(values, headers, ["fooding", "foodingideal"]),
    repairCost: sumColumns(values, headers, ["rm", "repairmaintenance"]),
    remarks: get("remarks", "remark", "comment", "comments"),
    status,
    columns,
  };
}

function parseSheet(
  sheetName: string,
  sheetIndex: number,
  grid: readonly (readonly unknown[])[],
  customers: Map<string, CustomerProfile>,
): { records: CustomerFinancialRecord[]; payments: CustomerPayment[]; followupCount: number } {
  const config = sheetConfig(sheetName);
  if (!config) return { records: [], payments: [], followupCount: 0 };
  const headerRowIndex = bestHeaderRow(grid);
  if (headerRowIndex < 0) return { records: [], payments: [], followupCount: 0 };

  const headers = grid[headerRowIndex].map(cleanCell);
  const parentRow = headerRowIndex > 0 ? grid[headerRowIndex - 1] : [];
  const pairs = paymentPairGroups(headers, parentRow);
  const deductions = deductionColumns(headers);
  const records: CustomerFinancialRecord[] = [];
  const payments: CustomerPayment[] = [];
  let followupCount = 0;

  for (let index = headerRowIndex + 1; index < grid.length; index += 1) {
    const values = grid[index].map(cleanCell);
    if (!values.some(Boolean)) continue;
    const isDueList = config.kind === "follow-up";
    const customerName = isDueList ? values[0] ?? "" : firstValue(values, headers, ["partyname", "customername", "customer", "companyname", "company"]);
    const customer = ensureCustomer(customers, customerName || (config.kind === "ledger" ? sheetName : ""), sheetName);
    if (!customer) continue;

    applyCustomerDetails(customer, values, headers, sheetName);
    if (isDueList) {
      followupCount += 1;
      continue;
    }

    const rowNumber = index + 1;
    const record = buildRecord(sheetName, sheetIndex, rowNumber, values, headers, config, customer);
    const hasFinancialData = record.tripId || record.invoiceNo || record.billedAmount || record.openingBalance || record.sourceBalance !== null;
    if (!hasFinancialData && config.kind !== "ledger") continue;
    records.push(record);
    if (record.isOpeningBalance) continue;

    const rowPayments: CustomerPayment[] = [];
    for (const pair of pairs) {
      const amount = toAmount(values[pair.amountIndex]);
      if (!amount) continue;
      rowPayments.push({
        id: `${record.id}_p${pair.amountIndex}`,
        customerId: customer.id,
        recordId: record.id,
        financialYear: record.financialYear,
        division: record.division,
        date: toDate(values[pair.dateIndex]),
        source: pair.source,
        entryType: pair.type,
        amount,
        sourceSheet: sheetName,
        rowNumber,
        reference: "",
      });
    }

    for (const deduction of deductions) {
      const amount = toAmount(values[deduction.index]);
      if (!amount) continue;
      rowPayments.push({
        id: `${record.id}_d${deduction.index}`,
        customerId: customer.id,
        recordId: record.id,
        financialYear: record.financialYear,
        division: record.division,
        date: record.invoiceDate || record.tripDate,
        source: deduction.source,
        entryType: deduction.type,
        amount: Math.abs(amount),
        sourceSheet: sheetName,
        rowNumber,
        reference: "",
      });
    }

    const hasBankReceipt = rowPayments.some((payment) => payment.entryType === "RECEIPT");
    const reportedReceived = firstValue(values, headers, ["rcvd", "received", "receivedamount", "receivedamt"]);
    if (!hasBankReceipt && toAmount(reportedReceived)) {
      rowPayments.push({
        id: `${record.id}_reported_receipt`,
        customerId: customer.id,
        recordId: record.id,
        financialYear: record.financialYear,
        division: record.division,
        date: record.invoiceDate || record.tripDate,
        source: "Received",
        entryType: "RECEIPT",
        amount: toAmount(reportedReceived),
        sourceSheet: sheetName,
        rowNumber,
        reference: "",
      });
    }
    payments.push(...rowPayments);
  }
  return { records, payments, followupCount };
}

export function parseCustomerWorksheet(
  sheetName: string,
  sheetIndex: number,
  grid: readonly (readonly unknown[])[],
): CustomerWorkbookSnapshot & { followupCount: number } {
  const customers = new Map<string, CustomerProfile>();
  const parsed = parseSheet(sheetName, sheetIndex, grid, customers);
  return { customers: Array.from(customers.values()), records: parsed.records, payments: parsed.payments, followupCount: parsed.followupCount };
}

export async function previewCustomerWorkbook(file: File): Promise<CustomerWorkbookPreview> {
  if (!/\.(xlsx|xls)$/i.test(file.name)) throw new Error("Choose an Excel workbook (.xlsx or .xls).");
  if (file.size > 20 * 1024 * 1024) throw new Error("The workbook must be smaller than 20 MB.");
  if (!file.size) throw new Error("The selected workbook is empty.");

  const buffer = await file.arrayBuffer();
  const workbook = XLSX.read(buffer, { type: "array", cellDates: true });
  const customers = new Map<string, CustomerProfile>();
  const records: CustomerFinancialRecord[] = [];
  const payments: CustomerPayment[] = [];
  const sheets: CustomerWorkbookSheet[] = [];

  workbook.SheetNames.forEach((name, index) => {
    const config = sheetConfig(name);
    const worksheet = workbook.Sheets[name];
    if (!config || !worksheet) return;
    const grid = XLSX.utils.sheet_to_json<unknown[]>(worksheet, { header: 1, raw: false, defval: "", blankrows: false });
    const parsed = parseSheet(name, index, grid, customers);
    records.push(...parsed.records);
    payments.push(...parsed.payments);
    const category = config.kind === "follow-up" ? "follow-up" : config.kind === "ledger" ? "ledger" : "trips";
    sheets.push({ name, index, category, rowCount: parsed.records.length + parsed.followupCount });
  });

  const digest = await crypto.subtle.digest("SHA-256", buffer);
  const fileDigest = digestToHex(digest);
  return { fileName: file.name, fileDigest, sheets, customers: Array.from(customers.values()), records, payments };
}

function digestToHex(value: ArrayBuffer) {
  return Array.from(new Uint8Array(value), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isCustomerDivision(value: unknown): value is CustomerDivision {
  return ["GST", "SAS", "Hiring", "3rd Party", "Legacy", "Ledger"].includes(String(value));
}

function isFinancialRecordType(value: unknown): value is CustomerFinancialRecord["recordType"] {
  return ["trip", "hiring", "opening", "statement"].includes(String(value));
}

function isCustomerPaymentType(value: unknown): value is CustomerPaymentType {
  return ["RECEIPT", "TDS", "DISCOUNT", "DAMAGE", "RETURN"].includes(String(value));
}

function readString(value: unknown) {
  return typeof value === "string" ? value : "";
}

function readNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function readNullableNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export async function saveCustomerWorkbookImport(preview: CustomerWorkbookPreview, selectedSheetNames: string[]): Promise<CustomerWorkbookImport> {
  const selected = new Set(selectedSheetNames);
  const records = preview.records.filter((record) => selected.has(record.sourceSheet));
  const payments = preview.payments.filter((payment) => selected.has(payment.sourceSheet));
  const customers = preview.customers.filter((customer) => customer.sourceSheets.some((sheetName) => selected.has(sheetName)));
  if (!records.length) throw new Error("Select at least one customer sheet containing trip, invoice, or ledger rows.");
  const user = auth.currentUser;
  if (!user) throw new Error("Sign in as an administrator to import Excel history.");

  const selectionKey = selectedSheetNames.slice().sort().join("|");
  const idDigest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${preview.fileDigest}:${selectionKey}`));
  const importId = digestToHex(idDigest);

  const writeRows = async (path: "customers" | "records" | "payments", rows: Array<CustomerProfile | CustomerFinancialRecord | CustomerPayment>) => {
    for (let start = 0; start < rows.length; start += 400) {
      const batch = writeBatch(db);
      for (const row of rows.slice(start, start + 400)) {
        batch.set(doc(db, "customerExcelImports", importId, path, row.id), row);
      }
      await batch.commit();
    }
  };

  await writeRows("customers", customers);
  await writeRows("records", records);
  await writeRows("payments", payments);
  const importRecord = {
    fileName: preview.fileName,
    rowCount: records.length,
    customerCount: customers.length,
    paymentCount: payments.length,
    sheetNames: selectedSheetNames,
    importedBy: user.uid,
    importedAt: serverTimestamp(),
  };
  await setDoc(doc(db, "customerExcelImports", importId), importRecord);
  return { id: importId, ...importRecord, importedAt: new Date().toISOString() };
}

function snapshotImport(documentId: string, data: Record<string, unknown>): CustomerWorkbookImport | undefined {
  if (
    typeof data.fileName !== "string"
    || typeof data.rowCount !== "number"
    || typeof data.customerCount !== "number"
    || typeof data.paymentCount !== "number"
    || !Array.isArray(data.sheetNames)
    || !data.sheetNames.every((name) => typeof name === "string")
  ) return undefined;
  const importedAt = data.importedAt instanceof Timestamp ? data.importedAt.toDate().toISOString() : "";
  const sheetNames = data.sheetNames.filter((name): name is string => typeof name === "string");
  return { id: documentId, fileName: data.fileName, rowCount: data.rowCount, customerCount: data.customerCount, paymentCount: data.paymentCount, sheetNames, importedAt };
}

export async function getCustomerWorkbookImports(): Promise<CustomerWorkbookImport[]> {
  const snapshot = await getDocs(collection(db, "customerExcelImports"));
  return snapshot.docs
    .map((document) => snapshotImport(document.id, document.data()))
    .filter((record): record is CustomerWorkbookImport => Boolean(record))
    .sort((first, second) => second.importedAt.localeCompare(first.importedAt));
}

export async function loadCustomerWorkbookSnapshot(importId: string): Promise<CustomerWorkbookSnapshot> {
  const [customersSnapshot, recordsSnapshot, paymentsSnapshot] = await Promise.all([
    getDocs(collection(db, "customerExcelImports", importId, "customers")),
    getDocs(collection(db, "customerExcelImports", importId, "records")),
    getDocs(collection(db, "customerExcelImports", importId, "payments")),
  ]);
  const customers = customersSnapshot.docs.flatMap((document) => {
    const data = document.data();
    if (typeof data.name !== "string") return [];
    return [{
      id: document.id,
      name: data.name,
      groupName: typeof data.groupName === "string" ? data.groupName : "",
      contactPerson: typeof data.contactPerson === "string" ? data.contactPerson : "",
      phone: typeof data.phone === "string" ? data.phone : "",
      salesPerson: typeof data.salesPerson === "string" ? data.salesPerson : "",
      remarks: typeof data.remarks === "string" ? data.remarks : "",
      sourceSheets: Array.isArray(data.sourceSheets) ? data.sourceSheets.filter((name): name is string => typeof name === "string") : [],
    }];
  });
  const records = recordsSnapshot.docs.flatMap((document) => {
    const data = document.data();
    if (typeof data.customerId !== "string" || typeof data.customerName !== "string" || typeof data.sourceSheet !== "string") return [];
    if (!isCustomerDivision(data.division) || !isFinancialRecordType(data.recordType)) return [];
    const columns = Array.isArray(data.columns)
      ? data.columns.flatMap((column) => {
        if (column === null || typeof column !== "object" || !("label" in column) || !("value" in column)) return [];
        return typeof column.label === "string" && typeof column.value === "string"
          ? [{ label: column.label, value: column.value }]
          : [];
      })
      : [];
    return [{
      id: document.id,
      customerId: data.customerId,
      customerName: data.customerName,
      groupName: readString(data.groupName),
      financialYear: readString(data.financialYear),
      division: data.division,
      sourceSheet: data.sourceSheet,
      rowNumber: readNumber(data.rowNumber),
      recordType: data.recordType,
      isOpeningBalance: data.isOpeningBalance === true,
      tripId: readString(data.tripId),
      invoiceNo: readString(data.invoiceNo),
      tripDate: readString(data.tripDate),
      endDate: readString(data.endDate),
      invoiceDate: readString(data.invoiceDate),
      workOrderNo: readString(data.workOrderNo),
      workOrderAmount: readNumber(data.workOrderAmount),
      agingDays: readNullableNumber(data.agingDays),
      bookedBy: readString(data.bookedBy),
      salesPerson: readString(data.salesPerson),
      contactPerson: readString(data.contactPerson),
      phone: readString(data.phone),
      routeFrom: readString(data.routeFrom),
      routeTo: readString(data.routeTo),
      site: readString(data.site),
      material: readString(data.material),
      vehicleNo: readString(data.vehicleNo),
      vehicleType: readString(data.vehicleType),
      mode: readString(data.mode),
      thirdPartyName: readString(data.thirdPartyName),
      billedAmount: readNumber(data.billedAmount),
      openingBalance: readNumber(data.openingBalance),
      sourceBalance: readNullableNumber(data.sourceBalance),
      thirdPartyCost: readNumber(data.thirdPartyCost),
      dieselCost: readNumber(data.dieselCost),
      tollCost: readNumber(data.tollCost),
      imprestCost: readNumber(data.imprestCost),
      foodingCost: readNumber(data.foodingCost),
      repairCost: readNumber(data.repairCost),
      remarks: readString(data.remarks),
      status: readString(data.status),
      columns,
    }];
  });
  const payments = paymentsSnapshot.docs.flatMap((document) => {
    const data = document.data();
    if (
      typeof data.customerId !== "string"
      || typeof data.recordId !== "string"
      || typeof data.amount !== "number"
      || !isCustomerPaymentType(data.entryType)
      || !isCustomerDivision(data.division)
    ) return [];
    return [{
      id: document.id,
      importId: typeof data.importId === "string" ? data.importId : undefined,
      customerId: data.customerId,
      recordId: data.recordId,
      financialYear: readString(data.financialYear),
      division: data.division,
      date: readString(data.date),
      source: readString(data.source),
      entryType: data.entryType,
      amount: data.amount,
      sourceSheet: readString(data.sourceSheet),
      rowNumber: readNumber(data.rowNumber),
      reference: readString(data.reference),
    }];
  });
  return { customers, records, payments };
}

export async function getManualCustomerProfiles(): Promise<CustomerProfile[]> {
  const snapshot = await getDocs(collection(db, "customers"));
  return snapshot.docs.flatMap((document) => {
    const data = document.data();
    if (data.source !== "manual" || typeof data.name !== "string") return [];
    return [{
      id: document.id,
      name: data.name,
      groupName: typeof data.groupName === "string" ? data.groupName : "",
      contactPerson: typeof data.contactPerson === "string" ? data.contactPerson : "",
      phone: typeof data.phone === "string" ? data.phone : "",
      salesPerson: typeof data.salesPerson === "string" ? data.salesPerson : "",
      remarks: typeof data.remarks === "string" ? data.remarks : "",
      sourceSheets: [],
      manual: true,
    }];
  });
}

export async function addManualCustomerProfile(input: Omit<CustomerProfile, "id" | "manual" | "sourceSheets">): Promise<CustomerProfile> {
  const user = auth.currentUser;
  if (!user) throw new Error("Sign in as an administrator to add a customer.");
  const name = normalizeCustomerName(input.name);
  if (!name) throw new Error("Enter a customer name.");
  const customer = { ...input, id: customerDocumentId(name), name, sourceSheets: [], manual: true };
  await setDoc(doc(db, "customers", customer.id), { ...customer, source: "manual", createdBy: user.uid, createdAt: serverTimestamp() });
  return customer;
}

export async function getManualCustomerPayments(): Promise<CustomerPayment[]> {
  const snapshot = await getDocs(collection(db, "paymentsLedger"));
  return snapshot.docs.flatMap((document) => {
    const data = document.data();
    if (
      typeof data.customerId !== "string"
      || typeof data.amount !== "number"
      || !isCustomerPaymentType(data.entryType)
    ) return [];
    return [{
      id: document.id,
      importId: typeof data.importId === "string" ? data.importId : undefined,
      customerId: data.customerId,
      recordId: typeof data.recordId === "string" ? data.recordId : "",
      financialYear: typeof data.financialYear === "string" ? data.financialYear : "",
      division: isCustomerDivision(data.division) ? data.division : "Legacy",
      date: typeof data.date === "string" ? data.date : "",
      source: typeof data.source === "string" ? data.source : "Manual",
      entryType: data.entryType,
      amount: data.amount,
      sourceSheet: "Manual entry",
      rowNumber: 0,
      reference: typeof data.reference === "string" ? data.reference : "",
    }];
  });
}

export async function addManualCustomerPayment(input: Omit<CustomerPayment, "id" | "createdAt" | "sourceSheet" | "rowNumber">): Promise<CustomerPayment> {
  const user = auth.currentUser;
  if (!user) throw new Error("Sign in as an administrator to record a payment.");
  if (!Number.isFinite(input.amount) || input.amount <= 0) throw new Error("Enter an amount greater than zero.");
  const reference = doc(collection(db, "paymentsLedger"));
  await setDoc(reference, { ...input, createdBy: user.uid, createdAt: serverTimestamp() });
  return { ...input, id: reference.id, sourceSheet: "Manual entry", rowNumber: 0 };
}
