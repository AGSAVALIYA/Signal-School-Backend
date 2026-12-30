const zlib = require('node:zlib');
const { promisify } = require('node:util');
const { sheetName } = require('./http');

// Writes Excel files: tables with one header line. ExcelJS, which still reads what people import, makes an object of every cell
// and packs the file in JavaScript: the register of a whole school held up everybody else for a quarter of a second. Here a sheet
// is one text, and zlib packs it outside the thread that answers requests (docs/performance.md).
const deflate = promisify(zlib.deflateRaw);

const NS = 'http://schemas.openxmlformats.org';
const MAIN = `xmlns="${NS}/spreadsheetml/2006/main"`;
const LINK = `${NS}/officeDocument/2006/relationships`;
const TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
const ENTITY = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
// Signs that XML does not allow go: one of them, copied into a name, and Excel refuses the whole file.
// eslint-disable-next-line no-control-regex
const clean = (v) => String(v).replace(/[&<>"\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, (c) => ENTITY[c] ?? '');
const letterOf = (i) => (i > 25 ? letterOf(Math.floor(i / 26) - 1) : '') + String.fromCharCode(65 + (i % 26)); // 0: A, 26: AA

// The styles a cell can have, and the red for absences.
const [PLAIN, HEADER, BOLD] = [0, 1, 2];
const FONT = '<sz val="11"/><name val="Calibri"/><family val="2"/>';
const XF = 'numFmtId="0" xfId="0"';
const STYLES = [
  `<styleSheet ${MAIN}>`,
  `<fonts count="2"><font>${FONT}</font><font><b/>${FONT}</font></fonts>`,
  '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>', // the first two are fixed
  '<fill><patternFill patternType="solid"><fgColor rgb="FFD6E3FF"/></patternFill></fill></fills>',
  '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>',
  '<border><left/><right style="thin"/><top/><bottom style="thin"/><diagonal/></border></borders>',
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>',
  `<cellXfs count="3"><xf ${XF} fontId="0" fillId="0" borderId="0"/>`,
  `<xf ${XF} fontId="1" fillId="2" borderId="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>`,
  `<xf ${XF} fontId="1" fillId="0" borderId="0" applyFont="1"/></cellXfs>`,
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>',
  '<dxfs count="1"><dxf><font><b/><color rgb="FFBA1A1A"/></font></dxf></dxfs></styleSheet>',
].join('');

function sheetXml({ columns, rows, sum, still = 0, landscape = true, red, filter }, numberOf) {
  const letters = columns.map((_, i) => letterOf(i));
  const row = (cells, n, style, height = '') => {
    let xml = `<row r="${n}"${height}>`;
    cells.forEach((v, i) => {
      if (v === null || v === undefined) return;
      const cell = `<c r="${letters[i]}${n}"${style ? ` s="${style}"` : ''}`;
      xml += typeof v === 'number' ? `${cell}><v>${v}</v></c>` : `${cell} t="s"><v>${numberOf(v)}</v></c>`;
    });
    return `${xml}</row>`;
  };
  const headers = columns.map(([header]) => header);
  const last = rows.length + 1;
  const [corner, end] = [`${letters[still]}2`, `${letters.at(-1)}${last}`];
  const pane = `<pane${still ? ` xSplit="${still}"` : ''} ySplit="1" topLeftCell="${corner}" activePane="${still ? 'bottomRight' : 'bottomLeft'}" state="frozen"/>`;
  return [
    `<worksheet ${MAIN}>`,
    `<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><sheetViews><sheetView workbookViewId="0">${pane}</sheetView></sheetViews>`,
    `<cols>${columns.map(([, width], i) => `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`).join('')}</cols>`,
    `<sheetData>${row(headers, 1, HEADER, ' ht="22" customHeight="1"')}`,
    ...rows.map((cells, i) => row(cells, i + 2, PLAIN)),
    `${sum ? row(sum, last + 1, BOLD) : ''}</sheetData>`,
    filter && `<autoFilter ref="A1:${end}"/>`,
    red &&
      rows.length &&
      `<conditionalFormatting sqref="${corner}:${end}"><cfRule type="cellIs" dxfId="0" priority="1" operator="equal"><formula>"${red}"</formula></cfRule></conditionalFormatting>`,
    `<printOptions gridLines="1"/><pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>
       <pageSetup paperSize="9" fitToHeight="0" orientation="${landscape ? 'landscape' : 'portrait'}"/>`,
    '</worksheet>',
  ]
    .filter(Boolean)
    .join('');
}

// Files in one archive, as an .xlsx is a zip of XML files. Each is made when it is its turn, so other requests are answered between.
async function zip(files) {
  const contents = [];
  const directory = [];
  let offset = 0;
  let count = 0;
  for (const [name, xml] of files) {
    const text = Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${xml}`);
    const packed = await deflate(text);
    const facts = Buffer.alloc(26);
    facts.writeUInt16LE(20, 0); // needs version 2.0
    facts.writeUInt16LE(8, 4); // packed with deflate
    facts.writeUInt16LE(33, 8); // on 1 January 1980
    facts.writeUInt32LE(zlib.crc32(text), 10);
    facts.writeUInt32LE(packed.length, 14);
    facts.writeUInt32LE(text.length, 18);
    facts.writeUInt16LE(name.length, 22);
    const place = Buffer.alloc(14);
    place.writeUInt32LE(offset, 10);
    contents.push(Buffer.from('PK\x03\x04'), facts, Buffer.from(name), packed);
    directory.push(Buffer.from('PK\x01\x02\x14\x00'), facts, place, Buffer.from(name));
    offset += 30 + name.length + packed.length;
    count += 1;
  }
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06');
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(Buffer.concat(directory).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...contents, ...directory, end]);
}

// The first 31 letters of two names may be the same; Excel wants every sheet to have its own.
function ownNames(sheets) {
  const used = new Set();
  return sheets.map(({ name }) => {
    let own = sheetName(name);
    for (let i = 2; used.has(own.toLowerCase()); i += 1) own = `${sheetName(name).slice(0, 27)} (${i})`;
    used.add(own.toLowerCase());
    return own;
  });
}

// A file of sheets { name, columns: [[header, width]], rows: [[text, number or null]] }. The header stays in sight, as do the first
// `still` columns, and is printed on every page; a page is as wide as the paper. `sum`: a last row in bold; `red`: the word that
// is shown in red; `filter`: a list to choose from in every header.
const xlsx = (sheets) => zip(partsOf(sheets));

function* partsOf(sheets) {
  const names = ownNames(sheets);
  const each = (make) => names.map((name, i) => make(i + 1, name)).join('');
  const link = (id, kind, target) => `<Relationship Id="${id}" Type="${LINK}/${kind}" Target="${target}"/>`;
  const links = (list) => `<Relationships xmlns="${NS}/package/2006/relationships">${list}</Relationships>`;
  const part = (path, type) => `<Override PartName="/xl/${path}" ContentType="${TYPE}.${type}+xml"/>`;
  yield [
    '[Content_Types].xml',
    `<Types xmlns="${NS}/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/>
     <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
     ${part('workbook.xml', 'sheet.main')}${part('styles.xml', 'styles')}${part('sharedStrings.xml', 'sharedStrings')}
     ${each((n) => part(`worksheets/sheet${n}.xml`, 'worksheet'))}</Types>`,
  ];
  yield ['_rels/.rels', links(link('book', 'officeDocument', 'xl/workbook.xml'))];
  const titles = each((n, name) => `<definedName name="_xlnm.Print_Titles" localSheetId="${n - 1}">'${clean(name.replaceAll("'", "''"))}'!$1:$1</definedName>`);
  yield [
    'xl/workbook.xml',
    `<workbook ${MAIN} xmlns:r="${LINK}"><sheets>${each((n, name) => `<sheet name="${clean(name)}" sheetId="${n}" r:id="sheet${n}"/>`)}</sheets>
     <definedNames>${titles}</definedNames></workbook>`,
  ];
  yield [
    'xl/_rels/workbook.xml.rels',
    links(
      link('styles', 'styles', 'styles.xml') +
        link('texts', 'sharedStrings', 'sharedStrings.xml') +
        each((n) => link(`sheet${n}`, 'worksheet', `worksheets/sheet${n}.xml`)),
    ),
  ];
  yield ['xl/styles.xml', STYLES];
  const texts = new Map(); // every text is written once, cells hold its number
  const numberOf = (v) => {
    if (!texts.has(v)) texts.set(v, texts.size);
    return texts.get(v);
  };
  for (const [i, sheet] of sheets.entries()) yield [`xl/worksheets/sheet${i + 1}.xml`, sheetXml(sheet, numberOf)];
  yield ['xl/sharedStrings.xml', `<sst ${MAIN}>${[...texts.keys()].map((v) => `<si><t>${clean(v)}</t></si>`).join('')}</sst>`];
}

module.exports = xlsx;
