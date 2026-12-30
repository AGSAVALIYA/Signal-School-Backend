// The Excel files that src/utils/xlsx.js writes by itself, read with ExcelJS.
const ExcelJS = require('exceljs');
const xlsx = require('../src/utils/xlsx');

const read = async (sheets) => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await xlsx(sheets));
  return wb;
};
const columns = (n) => Array.from({ length: n }, (_, i) => [`c${i + 1}`, 5 + i]);

test('cells keep their kind and place, also past column Z, and empty ones stay empty', async () => {
  const [ws] = (
    await read([{ name: 'A', columns: columns(60), rows: [Array.from({ length: 60 }, (_, i) => (i % 3 ? i : `t${i}`)), ['0012', null, undefined, 0]] }])
  ).worksheets;
  expect(ws.getCell('AA2').value).toBe(26);
  expect(ws.getCell('BH2').value).toBe(59);
  expect(ws.getCell('BB1').value).toBe('c54');
  expect(ws.getRow(3).values.slice(1)).toEqual(['0012', undefined, undefined, 0]);
  expect(ws.getColumn(2).width).toBe(6);
});

test('the header stays in sight and is printed on every page; the sum is bold and what is absent red', async () => {
  const [ws] = (await read([{ name: "Std 5 'A' & B", still: 1, columns: columns(3), rows: [['a', 'P', 'A']], sum: ['', 1, 0], red: 'A', filter: true }]))
    .worksheets;
  expect(ws.views[0]).toMatchObject({ state: 'frozen', xSplit: 1, ySplit: 1, topLeftCell: 'B2' });
  expect(ws.pageSetup).toMatchObject({ orientation: 'landscape', paperSize: 9, fitToPage: true, fitToHeight: 0, showGridLines: true, printTitlesRow: '1:1' });
  expect(ws.getCell('A1')).toMatchObject({ font: { bold: true }, fill: { fgColor: { argb: 'FFD6E3FF' } } });
  expect(ws.getCell('B3')).toMatchObject({ value: 1, font: { bold: true } });
  expect(ws.getCell('B2').font?.bold).toBeFalsy();
  expect(ws.conditionalFormattings).toMatchObject([{ ref: 'B2:C2', rules: [{ operator: 'equal', formulae: ['"A"'], style: { font: { bold: true } } }] }]);
  expect(ws.autoFilter).toBe('A1:C2');
});

test('every sheet has a name of its own that Excel accepts', async () => {
  const long = 'A class with a very long name, first';
  const wb = await read([long, `${long} half`, "it's", "'quoted'", '2026/27', '', 'IT*S'].map((name) => ({ name, columns: columns(1), rows: [] })));
  const names = wb.worksheets.map((ws) => ws.name);
  expect(names.slice(2)).toEqual(["it's", 'quoted', '2026-27', 'Sheet1', 'IT-S']);
  expect(new Set(names).size).toBe(7);
  expect(names.every((n) => n.length <= 31)).toBe(true);
});

test('any letters are allowed, a formula stays a text, and signs that would break the file are left out', async () => {
  const names = ['<b> & "x" \'y\'', 'आरव पवार', 'two\nlines', '👧🏽', '=1+1', 'a\u0000b\u000bc\uffffd'];
  const [ws] = (await read([{ name: 'A', columns: columns(1), rows: names.map((n) => [n]) }])).worksheets;
  expect(names.map((_, i) => ws.getCell(i + 2, 1).value)).toEqual([...names.slice(0, -1), 'abcd']);
});
