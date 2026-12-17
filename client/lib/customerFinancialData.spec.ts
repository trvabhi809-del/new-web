import { describe, expect, it } from "vitest";
import { normalizeCustomerName, parseCustomerWorksheet } from "./customerFinancialData";

describe("customer financial workbook import", () => {
  it("normalizes party names and separates bank receipts from deductions", () => {
    const bankGroups = Array<string>(20).fill("");
    bankGroups[11] = "TRV";
    bankGroups[12] = "BANK";
    bankGroups[13] = "SAS";
    bankGroups[14] = "BANK";
    const result = parseCustomerWorksheet("GST 2025-26", 3, [
      bankGroups,
      ["MONTH", "BOOKED BY", "TRIP ID", "INV.NO", "INV DATE", "GROUP", "PARTY NAME", "FROM", "TO", "MATERIAL", "INV AMOUNT", "DATE", "AMT", "DATE", "AMT", "LOSS/DISC", "TDS", "BALANCE", "RETURN AMT", "DISCOUNT"],
      ["SEPTEMBER", "NAWAZ", "1752", "608", "25-9-25", "AUTOMOTIVE", " Automotive Manufacture Pvt Ltd - AP ", "MAMBATTU", "TEKKALI", "KOBELCO", "150", "26-11-25", "140", "28-11-25", "3", "1", "2", "4", "0", "0"],
    ]);

    expect(normalizeCustomerName("  Automotive   Manufacture Pvt Ltd - AP ")).toBe("AUTOMOTIVE MANUFACTURE PVT LTD - AP");
    expect(result.customers[0]).toMatchObject({ name: "AUTOMOTIVE MANUFACTURE PVT LTD - AP", groupName: "AUTOMOTIVE" });
    expect(result.records[0]).toMatchObject({
      financialYear: "2025-26",
      division: "GST",
      tripId: "1752",
      invoiceNo: "608",
      billedAmount: 150,
      sourceBalance: 4,
    });
    expect(result.payments.map(({ entryType, source, amount }) => [entryType, source, amount])).toEqual([
      ["RECEIPT", "TRV Bank", 140],
      ["RECEIPT", "SAS Bank", 3],
      ["DISCOUNT", "LOSS/DISC", 1],
      ["TDS", "TDS", 2],
    ]);
  });

  it("treats opening rows as opening balance instead of trip or payment activity", () => {
    const result = parseCustomerWorksheet("HIRING 2025-26", 6, [
      ["SL NO", "DATE", "STATUS", "INV NO", "COMPANY", "SITE", "AMOUNT", "RCVD", "BALANCE"],
      ["1", "01/04/2025", "", "OPENING", "MEGHA", "SUSPENCE", "", "840975", "-840975"],
    ]);

    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({
      customerName: "MEGHA",
      recordType: "opening",
      isOpeningBalance: true,
      billedAmount: 0,
      openingBalance: -840975,
    });
    expect(result.payments).toEqual([]);
  });

  it("keeps due-list follow-up data out of financial totals", () => {
    const result = parseCustomerWorksheet("Due List ", 7, [
      ["GST CUSTOMERS", "GROUP", "Contact Person", "CONTACT NO.", "BILL TYPE", "TRIP ID", "BALANCE", "SALES PERSON", "Remarks"],
      ["=AUTOMOTIVE", "C5", "Raju", "9876543210", "GST", "608", "=1,140,727", "NAWAZ", "=3 INVOICE SEND TO CUSTOMER"],
    ]);

    expect(result.followupCount).toBe(1);
    expect(result.customers[0]).toMatchObject({
      name: "AUTOMOTIVE",
      groupName: "C5",
      salesPerson: "NAWAZ",
      remarks: "3 INVOICE SEND TO CUSTOMER",
    });
    expect(result.records).toEqual([]);
    expect(result.payments).toEqual([]);
  });
});
