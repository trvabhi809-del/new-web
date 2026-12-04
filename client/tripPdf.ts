import type { TripRecord } from "@/firebase";

export type LrFormValues = {
  lrNumber: string;
  date: string;
  eWayBillNumber: string;
  vehicleNumber: string;
  fromLocation: string;
  toLocation: string;
  consignorName: string;
  consigneeName: string;
  materialDescription: string;
  weight: string;
  freightAmount: string;
  thirdPartyName: string;
  consignorAddress?: string;
  consignorGstin?: string;
  placeOfDispatch?: string;
  consigneeAddress?: string;
  consigneeGstin?: string;
  placeOfDelivery?: string;
  freightPayer?: "Consignor" | "Consignee";
  packages?: string;
  actualWeight?: string;
  chargedWeight?: string;
  rate?: string;
  mazdoorHireCharges?: string;
  handlingCharges?: string;
  riskDetentionCharges?: string;
  totalFreightAmount?: string;
  insuranceStatus?: "not-insured" | "insured";
  insuranceCompany?: string;
  policyNumber?: string;
  riskAmount?: string;
};

type PdfLogo = {
  width: number;
  height: number;
  data: string;
};

const escapePdfText = (value: string) => value.trim().replace(/\s+/g, " ").replace(/[^\x20-\x7E]/g, "?").replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");

const pdfText = (value: string, x: number, y: number, size: number, font = "F1", color = "0.16 0.19 0.24") => {
  const text = escapePdfText(value) || "-";
  return `${color} rg BT /${font} ${size} Tf ${x} ${y} Td (${text}) Tj ET`;
};

const centeredPdfText = (value: string, y: number, size: number, font = "F1", color = "0.08 0.20 0.36") => pdfText(value, Math.max(36, (612 - value.length * size * 0.52) / 2), y, size, font, color);

const wrapPdfText = (value: string, maxCharacters: number) => {
  const words = value.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return ["-"];
  const lines: string[] = [];
  let line = "";
  words.forEach((word) => {
    while (word.length > maxCharacters) {
      if (line) {
        lines.push(line);
        line = "";
      }
      lines.push(word.slice(0, maxCharacters));
      word = word.slice(maxCharacters);
    }
    const nextLine = line ? `${line} ${word}` : word;
    if (line && nextLine.length > maxCharacters) {
      lines.push(line);
      line = word;
    } else {
      line = nextLine;
    }
  });
  if (line) lines.push(line);
  return lines;
};

const roundedRect = (x: number, y: number, width: number, height: number, radius = 5) => {
  const curve = radius * 0.5523;
  return [
    `${x + radius} ${y} m`,
    `${x + width - radius} ${y} l`,
    `${x + width - radius + curve} ${y} ${x + width} ${y + radius - curve} ${x + width} ${y + radius} c`,
    `${x + width} ${y + height - radius} l`,
    `${x + width} ${y + height - radius + curve} ${x + width - radius + curve} ${y + height} ${x + width - radius} ${y + height} c`,
    `${x + radius} ${y + height} l`,
    `${x + radius - curve} ${y + height} ${x} ${y + height - radius + curve} ${x} ${y + height - radius} c`,
    `${x} ${y + radius} l`,
    `${x} ${y + radius - curve} ${x + radius - curve} ${y} ${x + radius} ${y} c`,
    "h",
  ].join("\n");
};

const pdfLinkAnnotation = (url: string, left: number, bottom: number, right: number, top: number) =>
  `<< /Type /Annot /Subtype /Link /Rect [${left} ${bottom} ${right} ${top}] /Border [0 0 0] /A << /S /URI /URI (${escapePdfText(url)}) /NewWindow true >> >>`;

const createPdfBlob = (content: string, logo: PdfLogo | null, annotationObjects: string[]) => {
  const contentObjectNumber = logo ? 7 : 6;
  const firstAnnotationObjectNumber = contentObjectNumber + 1;
  const annotationRefs = annotationObjects.map((_, index) => `${firstAnnotationObjectNumber + index} 0 R`).join(" ");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R /F2 5 0 R >>${logo ? " /XObject << /Logo 6 0 R >>" : ""} >> /Annots [${annotationRefs}] /Contents ${contentObjectNumber} 0 R >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>",
    ...(logo ? [`<< /Type /XObject /Subtype /Image /Width ${logo.width} /Height ${logo.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${logo.data.length + 1} >>\nstream\n${logo.data}>\nendstream`] : []),
    `<< /Length ${new TextEncoder().encode(content).length} >>\nstream\n${content}\nendstream`,
    ...annotationObjects,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const crossReferenceOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  offsets.slice(1).forEach((offset) => { pdf += `${String(offset).padStart(10, "0")} 00000 n \n`; });
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${crossReferenceOffset}\n%%EOF`;
  return new Blob([pdf], { type: "application/pdf" });
};

const loadPdfLogo = (assetPath: string, maxHeight: number) => (async (): Promise<PdfLogo | null> => {
  const response = await fetch(assetPath);
  if (!response.ok) return null;
  const imageUrl = URL.createObjectURL(await response.blob());
  try {
    const image = new Image();
    image.src = imageUrl;
    await image.decode();
    const scale = Math.min(1, maxHeight / image.naturalHeight);
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);
    context.drawImage(image, 0, 0, width, height);
    const pixels = context.getImageData(0, 0, width, height).data;
    let data = "";
    for (let index = 0; index < pixels.length; index += 4) {
      data += [pixels[index], pixels[index + 1], pixels[index + 2]].map((channel) => channel.toString(16).padStart(2, "0")).join("");
    }
    return { width, height, data };
  } finally {
    URL.revokeObjectURL(imageUrl);
  }
})();

let logoPromise: Promise<PdfLogo | null> | null = null;
const loadLogo = () => {
  if (!logoPromise) logoPromise = loadPdfLogo("/vasudev-logo.webp", 54);
  return logoPromise;
};

const dateValue = (value: unknown) => {
  if (!value) return null;
  if (typeof value === "object" && value !== null && "toDate" in value && typeof value.toDate === "function") return value.toDate() as Date;
  if (typeof value === "object" && value !== null && "seconds" in value && typeof value.seconds === "number") return new Date(value.seconds * 1000);
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date;
};

const dateLabel = (value: unknown) => dateValue(value)?.toLocaleDateString("en-IN", { day: "2-digit", month: "2-digit", year: "numeric" }) || "-";
const getLocationLink = (location: string) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(location.trim())}`;
const getRouteLink = (from: string, to: string) => `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(from.trim())}&destination=${encodeURIComponent(to.trim())}`;

const buildTripPdf = (trip: TripRecord, remarks: string, contactNumber: string, includeCompanyName: boolean, logo: PdfLogo | null) => {
  const commands = [
    "q", "0.98 0.99 1 rg", "0 0 612 792 re", "f", "Q",
    "0.08 0.20 0.36 rg", "42 684 528 4 re", "f",
    ...(logo ? [`q ${logo.width * (48 / logo.height)} 0 0 48 ${(612 - logo.width * (48 / logo.height)) / 2} 738 cm /Logo Do Q`] : []),
    centeredPdfText("TR VASUDEV ENGINEERING PVT LTD", 720, 18, "F2"),
    pdfText("TRIP INFORMATION", 42, 658, 9, "F2", "0.08 0.20 0.36"),
  ];
  const addInfoCard = (label: string, value: string, x: number, y: number, width: number, prominent = false) => {
    commands.push("0.84 0.88 0.93 RG", prominent ? "0.93 0.96 1 rg" : "0.995 0.997 1 rg", roundedRect(x, y, width, 48), "B", pdfText(label.toUpperCase(), x + 12, y + 34, 7.5, "F2", prominent ? "0.08 0.20 0.36" : "0.32 0.36 0.42"));
    wrapPdfText(value || "-", Math.floor((width - 24) / 5.2)).slice(0, 2).forEach((line, index) => commands.push(pdfText(line, x + 12, y + 17 - index * 10, prominent ? 11 : 10)));
  };
  const columnGap = 12;
  const cardWidth = (528 - columnGap) / 2;
  const rightColumn = 42 + cardWidth + columnGap;
  addInfoCard("From Location", trip.fromLocation, 42, 590, cardWidth);
  addInfoCard("To Location", trip.toLocation, rightColumn, 590, cardWidth);
  addInfoCard("Material / Dimensions", trip.materialDimensions, 42, 532, cardWidth);
  addInfoCard("Weight", trip.weight, rightColumn, 532, cardWidth);
  addInfoCard("Trip ID", trip.id, 42, 474, cardWidth, true);
  addInfoCard("Customer / Company", includeCompanyName ? trip.customerCompanyName : "", rightColumn, 474, cardWidth);
  addInfoCard("Date", dateLabel(trip.createdAt), 42, 416, cardWidth);
  addInfoCard("Vehicle No.", trip.vehicleNumber, rightColumn, 416, cardWidth, true);
  const routeLink = getRouteLink(trip.fromLocation, trip.toLocation);
  const fromLocationLink = getLocationLink(trip.fromLocation);
  const toLocationLink = getLocationLink(trip.toLocation);
  commands.push(pdfText("TRIP ROUTE", 42, 388, 9, "F2", "0.08 0.20 0.36"), "0.88 0.92 0.97 RG", "0.96 0.98 1 rg", roundedRect(42, 272, 528, 96), "B", pdfText("FROM", 64, 344, 7.5, "F2", "0.32 0.36 0.42"), pdfText(trip.fromLocation, 64, 326, 12, "F2", "0.08 0.20 0.36"), pdfText("TO", 64, 300, 7.5, "F2", "0.32 0.36 0.42"), pdfText(trip.toLocation, 64, 282, 12, "F2", "0.08 0.20 0.36"), "0.08 0.20 0.36 rg", roundedRect(390, 300, 154, 30, 4), "f", pdfText("OPEN ROUTE IN GOOGLE MAPS", 420, 311, 7, "F2", "1 1 1"), pdfText("LOCATION LINKS", 42, 250, 8, "F2", "0.32 0.36 0.42"), pdfText("From", 42, 232, 7, "F2", "0.32 0.36 0.42"), pdfText("To", 42, 190, 7, "F2", "0.32 0.36 0.42"));
  wrapPdfText(fromLocationLink, 92).slice(0, 2).forEach((line, index) => commands.push(pdfText(line, 70, 232 - index * 10, 6.5)));
  wrapPdfText(toLocationLink, 92).slice(0, 2).forEach((line, index) => commands.push(pdfText(line, 70, 190 - index * 10, 6.5)));
  commands.push(pdfText("ADDITIONAL DETAILS", 42, 144, 9, "F2", "0.08 0.20 0.36"), "0.84 0.88 0.93 RG", "0.995 0.997 1 rg", roundedRect(42, 50, 528, 70), "B", pdfText("REMARKS", 58, 97, 7.5, "F2", "0.32 0.36 0.42"), pdfText("CONTACT NUMBER", 382, 97, 7.5, "F2", "0.32 0.36 0.42"), pdfText(contactNumber || "-", 382, 78, 11, "F2", "0.08 0.20 0.36"), "0.84 0.88 0.93 RG", "378 62 m 378 108 l S");
  wrapPdfText(remarks || "-", 50).slice(0, 3).forEach((line, index) => commands.push(pdfText(line, 58, 80 - index * 11, 9)));
  commands.push("0.84 0.88 0.93 RG", "42 34 m 570 34 l S", pdfText("TR VASUDEV ENGINEERING PVT LTD  |  TRIP DETAILS", 42, 20, 7.5));
  return createPdfBlob(commands.join("\n"), logo, [pdfLinkAnnotation(routeLink, 390, 300, 544, 330), pdfLinkAnnotation(fromLocationLink, 70, 210, 570, 236), pdfLinkAnnotation(toLocationLink, 70, 168, 570, 194)]);
};

const buildLrPdf = (form: LrFormValues, logo: PdfLogo | null) => {
  const navy = "0.08 0.20 0.36";
  const textColor = "0.12 0.14 0.18";
  const muted = "0.30 0.33 0.36";
  const border = "0.38 0.44 0.44";
  const lightBlue = "0.93 0.95 0.97";
  const commands = ["1 1 1 rg", "0 0 612 792 re", "f"];
  const display = (value: string | undefined, fallback = "________________") => value?.trim() || fallback;
  const short = (value: string | undefined, length: number, fallback?: string) => display(value || "", fallback).slice(0, length);
  const amount = (value: string | undefined) => value?.trim() ? `Rs. ${value.trim()}` : "Rs. ____________";
  const addBox = (x: number, y: number, width: number, height: number, fill = "1 1 1") => commands.push(`${border} RG`, `${fill} rg`, `${x} ${y} ${width} ${height} re`, "B");
  const addLine = (x1: number, y1: number, x2: number, y2: number) => commands.push(`${border} RG`, `${x1} ${y1} m ${x2} ${y2} l S`);
  const addCheckbox = (x: number, y: number, checked: boolean) => { commands.push(`${border} RG`, `${x} ${y} 7 7 re S`); if (checked) commands.push(`${navy} RG`, `${x + 1.5} ${y + 3.5} m ${x + 3} ${y + 1.5} l ${x + 5.8} ${y + 5.5} l S`); };
  const addField = (label: string, value: string | undefined, x: number, y: number, length: number) => commands.push(pdfText(`${label}:`, x, y, 7.3, "F2", textColor), pdfText(short(value, length), x + label.length * 4.1 + 8, y, 7.1, "F1", textColor));
  addBox(30, 24, 552, 744);
  commands.push(`${navy} RG`, "2 w", "30 24 552 744 re S", "1 w", ...(logo ? [`q ${logo.width * (48 / logo.height)} 0 0 48 ${582 - logo.width * (48 / logo.height)} 710 cm /Logo Do Q`] : []), pdfText("TR VASUDEV ENGINEERING PVT LTD", 36, 746, 14, "F2", navy), pdfText("Regd/Delivery Office: #7-288, Atchampeta Junction, ADB Road, Kakinada, Kakinada Dist - 533005, A.P.", 36, 733, 6.2, "F1", muted), pdfText("GSTIN: 37AAFCT9395P2Z5  |  PAN: AAFCT9395P  |  Ph: 18001211122, 0884-2306665", 36, 722, 6.1, "F2", muted));
  addBox(30, 686, 552, 20, lightBlue); addBox(30, 666, 552, 20, lightBlue); addLine(206, 666, 206, 706); addLine(364, 666, 364, 706);
  commands.push(pdfText(`LR / Receipt No: TRV/2026/${short(form.lrNumber, 16, "___________")}`, 36, 694, 7.4, "F2", navy), pdfText(`Date: ${form.date || "____ / ____ / 20__"}`, 214, 694, 7.4, "F2", navy), pdfText(`E-Way Bill No: ${short(form.eWayBillNumber, 23)}`, 372, 694, 7.4, "F2", navy), pdfText(`Truck / Vehicle No: ${short(form.vehicleNumber, 17)}`, 36, 674, 7.4, "F2", navy), pdfText(`From: ${short(form.fromLocation, 20)}`, 214, 674, 7.4, "F2", navy), pdfText(`To: ${short(form.toLocation, 26)}`, 372, 674, 7.4, "F2", navy));
  commands.push(`${navy} rg`, "30 646 552 20 re", "f", pdfText("CONSIGNOR (BILL FROM / DISPATCH)", 36, 653, 8, "F2", "1 1 1"), pdfText("CONSIGNEE (BILL TO / DELIVERY)", 318, 653, 8, "F2", "1 1 1"));
  addBox(30, 564, 552, 82); addLine(306, 564, 306, 646); addField("Name", form.consignorName, 36, 628, 42); addField("Address", form.consignorAddress, 36, 609, 38); addField("GSTIN", form.consignorGstin, 36, 590, 30); addField("Place of Dispatch", form.placeOfDispatch || form.fromLocation, 36, 571, 27); addField("Name", form.consigneeName, 316, 628, 42); addField("Address", form.consigneeAddress, 316, 609, 38); addField("GSTIN", form.consigneeGstin, 316, 590, 30); addField("Place of Delivery", form.placeOfDelivery || form.toLocation, 316, 571, 28);
  addBox(30, 526, 552, 32, lightBlue); commands.push(pdfText("Billing Party:", 36, 545, 7.8, "F2", navy)); ["Consignor", "Consignee"].forEach((option, index) => { const x = [180, 264][index]; addCheckbox(x, 545, form.freightPayer === option); commands.push(pdfText(option, x + 12, 545, 7.4, "F2", textColor)); });
  addBox(30, 452, 552, 66); commands.push(`${navy} rg`, "30 496 552 22 re", "f"); [86, 280, 350, 420, 490].forEach((x) => addLine(x, 452, x, 518)); addLine(30, 474, 582, 474); addLine(30, 496, 582, 496); commands.push(pdfText("Packages", 39, 504, 7, "F2", "1 1 1"), pdfText("Description (Said to Contain)", 122, 504, 7, "F2", "1 1 1"), pdfText("Actual Weight", 284, 504, 6.7, "F2", "1 1 1"), pdfText("Charged Weight", 355, 504, 6.7, "F2", "1 1 1"), pdfText("Rate (Rs.)", 434, 504, 6.7, "F2", "1 1 1"), pdfText("Amount (Rs.)", 502, 504, 6.7, "F2", "1 1 1"), pdfText(short(form.packages, 8, "____"), 38, 483, 7.3, "F1", textColor), pdfText(short(form.materialDescription, 30), 92, 483, 7, "F1", textColor), pdfText(short(form.actualWeight || form.weight, 12), 284, 483, 7, "F1", textColor), pdfText(short(form.chargedWeight || form.weight, 12), 355, 483, 7, "F1", textColor), pdfText(short(form.rate, 11), 425, 483, 7, "F1", textColor), pdfText(short(form.freightAmount, 11), 498, 483, 7, "F1", textColor));
  const charges: Array<[string, string | undefined]> = [["Freight Charges", form.freightAmount], ["Mazdoor Hire Charges", form.mazdoorHireCharges], ["Stationary/Handling", form.handlingCharges], ["Risk & Detention", form.riskDetentionCharges]];
  charges.forEach(([label, value], index) => { const x = 30 + index * 110; addBox(x, 396, 110, 44); commands.push(`${lightBlue} rg`, `${x} 424 110 16 re`, "f", pdfText(label, x + 9, 430, 6.7, "F2", navy), pdfText(amount(value), x + 10, 405, 7, "F1", textColor)); });
  addBox(470, 396, 112, 44); commands.push(`${navy} rg`, "470 424 112 16 re", "f", pdfText("Total Freight Amount (Rs.)", 476, 430, 6.2, "F2", "1 1 1"), pdfText(amount(form.totalFreightAmount || form.freightAmount), 480, 405, 7.3, "F2", textColor));
  addBox(30, 354, 552, 34, lightBlue); addCheckbox(160, 375, form.insuranceStatus !== "insured"); addCheckbox(300, 375, form.insuranceStatus === "insured"); commands.push(pdfText("INSURANCE DECLARATION:", 36, 375, 7.8, "F2", navy), pdfText("Consignment Not Insured", 179, 375, 7.2, "F2", textColor), pdfText("Consignment Insured", 319, 375, 7.2, "F2", textColor), pdfText(`Company Name: ${short(form.insuranceCompany, 20)}`, 36, 361, 6.8, "F1", textColor), pdfText(`Policy No: ${short(form.policyNumber, 21)}`, 232, 361, 6.8, "F1", textColor), pdfText(`Risk Amount: ${amount(form.riskAmount)}`, 410, 361, 6.8, "F1", textColor));
  addBox(30, 86, 552, 256); commands.push("1 1 1 rg", "30 322 552 20 re", "f", `${navy} RG`, "30 322 m 582 322 l S", pdfText("MANDATORY TERMS, CONDITIONS & LEGAL UNDERTAKINGS", 36, 329, 8, "F2", navy));
  const terms = ["Owner's Risk & Liability Cap: Goods are accepted for transport strictly at Owner's Risk. Cargo insurance is the sole responsibility of the Consignor.", "Force Majeure & Exclusions: The carrier shall not be liable for damage or delays arising from acts of God, storms, floods, fires, riots, war, or bad road conditions.", "Improper Packing & Fragile Items: No liability is accepted for breakage or loss resulting from inadequate packing or improper loading.", "Detention Charges: Delays in loading or unloading beyond scheduled timelines attract detention or waiting charges.", "E-Way Bill & Permits: The Consignor or Consignee is responsible for valid documentation, tax permits, and E-Way Bills.", "Claims & Jurisdiction: All legal disputes are subject exclusively to the courts in Kakinada, Andhra Pradesh."];
  let termsY = 310;
  terms.forEach((term, index) => { const separator = term.indexOf(": "); const heading = term.slice(0, separator); const detail = term.slice(separator + 2); commands.push(pdfText(`${index + 1}. ${heading}:`, 38, termsY, 6.1, "F2", navy)); termsY -= 7.5; wrapPdfText(detail, 164).forEach((line) => { commands.push(pdfText(line, 38, termsY, 6.1, "F1", textColor)); termsY -= 7.5; }); termsY -= 1.5; });
  commands.push(pdfText("Consignor's Signature & Stamp", 64, 42, 7.4, "F2", navy), pdfText("Driver's Signature", 258, 42, 7.4, "F2", navy), pdfText("For T R Vasudev Engineering Pvt. Ltd.", 424, 42, 7.4, "F2", navy), pdfText("(Authorized Signatory)", 463, 31, 6.8, "F1", navy));
  return createPdfBlob(commands.join("\n"), logo, []);
};

export type PdfResult = { blob: Blob; file: File; fileName: string };

export async function generateTripPdf(trip: TripRecord, remarks: string, contactNumber: string, includeCompanyName: boolean): Promise<PdfResult> {
  const blob = buildTripPdf(trip, remarks, contactNumber, includeCompanyName, await loadLogo());
  const fileName = `TRV_Trip_${trip.id}.pdf`;
  return { blob, file: new File([blob], fileName, { type: "application/pdf" }), fileName };
}

export async function generateLrPdf(form: LrFormValues): Promise<PdfResult> {
  const blob = buildLrPdf(form, await loadLogo());
  const fileName = `TRV_LR_${form.lrNumber || "draft"}.pdf`;
  return { blob, file: new File([blob], fileName, { type: "application/pdf" }), fileName };
}

export function downloadPdf(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
