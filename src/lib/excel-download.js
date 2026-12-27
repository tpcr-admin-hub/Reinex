/**
 * Excel files built in the browser. A sheet is plain data, so what a file holds is tested without a
 * browser: { name, columns: [{ header, key, width?, type? }], rows, totalRow?, notes? }.
 * A column of type 'money' takes shekels and is shown as ₪; 'date' takes a 'YYYY-MM-DD' key and is
 * written as a real date; 'number' is a plain number.
 */
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const FORMATS = { money: '#,##0.00 "₪"', date: 'dd/mm/yyyy', number: '#,##0.##' };

// Excel dates have no time zone: exceljs writes the UTC day, so the key is read as UTC midnight.
function cellValue(type, value) {
  if (value === null || value === undefined || value === '') return null;
  if (type === 'date') return new Date(`${value}T00:00:00Z`);
  return value;
}

/** Adds the sheets to an exceljs workbook, right to left. */
export function fillWorkbook(workbook, sheets) {
  for (const { name, columns, rows, totalRow = null, notes = [] } of sheets) {
    const sheet = workbook.addWorksheet(name, { views: [{ rightToLeft: true, state: 'frozen', ySplit: 1 }] });
    sheet.columns = columns.map(({ header, key, width, type }) => ({
      header,
      key,
      width: width || Math.max(10, header.length + 4),
      style: FORMATS[type] ? { numFmt: FORMATS[type] } : {},
    }));
    const add = (row) => sheet.addRow(Object.fromEntries(
      columns.map(({ key, type }) => [key, cellValue(type, row[key])]),
    ));
    rows.forEach(add);
    sheet.getRow(1).font = { bold: true };
    if (totalRow) add(totalRow).font = { bold: true };
    if (notes.length > 0) sheet.addRow([]);
    for (const note of notes) sheet.addRow([note]);
  }
  return workbook;
}

/** Builds the file and downloads it. exceljs loads only when a file is asked for. */
export async function downloadExcel(sheets, fileName) {
  const { default: ExcelJS } = await import('exceljs');
  const buffer = await fillWorkbook(new ExcelJS.Workbook(), sheets).xlsx.writeBuffer();
  const url = URL.createObjectURL(new Blob([buffer], { type: XLSX_TYPE }));
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName.replace(/[\\/:*?"<>|]/g, '-');
  link.click();
  URL.revokeObjectURL(url);
}
