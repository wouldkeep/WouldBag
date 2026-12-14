import { crc32, deflateSync } from 'node:zlib';

export function syntheticPaper() {
  const stream = 'BT /F1 14 Tf 72 700 Td (Synthetic catalog reference: example data) Tj ET\n';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + 'endstream',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const position = pdf.length;
    pdf += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
    return position;
  });
  const xref = pdf.length;
  pdf += 'xref\n0 6\n0000000000 65535 f \n';
  for (const offset of offsets) pdf += String(offset).padStart(10, '0') + ' 00000 n \n';
  return Buffer.from(pdf + 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n');
}

export const observations = 'sample,signal\nA,2\nB,4\nC,6\n';
export const analysis = [
  'import csv, struct, sys, zlib',
  'from pathlib import Path',
  '',
  'with open(sys.argv[1], newline="", encoding="utf-8") as stream:',
  '    values = [int(row["signal"]) for row in csv.DictReader(stream)]',
  'width, height = len(values) * 20, 20',
  'def chunk(kind, data):',
  '    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))',
  'scan = b"".join(b"\\0" + bytes(44 if x % 20 < 14 and height - y <= 3 * values[x // 20] else 245',
  '                            for x in range(width)) for y in range(height))',
  'png = b"\\x89PNG\\r\\n\\x1a\\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 0, 0, 0, 0))',
  'png += chunk(b"IDAT", zlib.compress(scan, 0)) + chunk(b"IEND", b"")',
  'Path(sys.argv[2]).write_bytes(png)',
  '',
].join('\n');

export function plot() {
  const values = observations.trim().split('\n').slice(1).map(line => Number(line.split(',')[1]));
  const width = 20 * values.length;
  const height = 20;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  const scan = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      scan[y * (width + 1) + 1 + x] = x % 20 < 14 && height - y <= 3 * values[Math.floor(x / 20)] ? 44 : 245;
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(scan, { level: 0 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

function chunk(kind, data) {
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length);
  result.write(kind, 4, 4, 'ascii');
  data.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), 8 + data.length);
  return result;
}
