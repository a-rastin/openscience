import type pg from "pg";
import { deflateRawSync } from "node:zlib";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(content: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of content) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ZipEntrySpec {
  name: string;
  content?: Buffer | string;
  method?: number;
  externalAttr?: number;
  flags?: number;
  corruptCrc?: boolean;
}

export function buildZip(entries: ZipEntrySpec[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const raw = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content ?? "", "utf8");
    const method = entry.method ?? 0;
    const data =
      method === 8 ? deflateRawSync(raw, { level: 1 }) : raw;
    let crc = crc32(raw);
    if (entry.corruptCrc) crc = (crc ^ 0xffffffff) >>> 0;
    const flags = (entry.flags ?? 0) | 0x800;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, data);

    const central = Buffer.alloc(46);
    const unix = entry.externalAttr !== undefined;
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(unix ? 0x0314 : 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(entry.externalAttr ?? 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDirectory, end]);
}

export function pdf(label = "MAIN"): Buffer {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n${label}\n%%EOF\n`,
  );
}

export function pdfOfSize(size: number): Buffer {
  const header = Buffer.from("%PDF-1.4\n");
  const footer = Buffer.from("\n%%EOF\n");
  const content = Buffer.alloc(size, 0x0a);
  header.copy(content, 0);
  footer.copy(content, size - footer.length);
  return content;
}

export function docx(): Buffer {
  return buildZip([
    {
      name: "[Content_Types].xml",
      content: Buffer.from("<Types></Types>"),
    },
    {
      name: "word/document.xml",
      content: Buffer.from("<w:document></w:document>"),
    },
  ]);
}

export function html(label = "SLIDES"): Buffer {
  return Buffer.from(
    `<!DOCTYPE html><html><head><title>${label}</title></head><body>${label}</body></html>`,
  );
}

export function validArchive(offering = "paper"): Buffer {
  const entries: ZipEntrySpec[] = [
    { name: "main.pdf", content: pdf("MAIN") },
    { name: "main.docx", content: docx() },
  ];
  if (offering !== "paper") {
    entries.push(
      { name: "slides.pdf", content: pdf("SLIDES") },
      { name: "slides.html", content: html() },
    );
  }
  return buildZip(entries);
}

export async function cleanupOrder(
  client: pg.Client,
  orderId: number,
  reference: string,
): Promise<void> {
  await client.query(
    `DELETE FROM orders_documentmirror
     WHERE file_reference_id IN (
       SELECT id FROM orders_filereference WHERE order_id = $1
     )`,
    [orderId],
  );
  await client.query("DELETE FROM orders_filereference WHERE order_id = $1", [
    orderId,
  ]);
  await client.query(
    "DELETE FROM outbox_outboxwork WHERE payload->>'order_reference' = $1",
    [reference],
  );
  await client.query("DELETE FROM revisions_revision WHERE order_id = $1", [
    orderId,
  ]);
  await client.query("DELETE FROM orders_order WHERE id = $1", [orderId]);
}
