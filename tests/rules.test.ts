import assert from "node:assert/strict";
import test from "node:test";
import { appendFile, readFile } from "node:fs/promises";
import { InputError } from "../src/markup.js";
import { compareReads, scanFile } from "../src/recovery.js";
import { trace } from "../src/reports.js";
import { ticketStatus } from "../src/dispatch.js";
import { batch, book, load, move, place, samples, temp } from "./fixtures.js";

// 同一书名的两种写法：NFC 单码位与带组合字符的序列
const NFC = "café";
const NFD = "café";

test("不同语种、不同版次的书目各自成册，合并不互相混入", async () => {
  const { catalog } = await samples();
  const ledger = load(
    batch("A", 1, book("Myths", "zh", 7, 2, "山谷") + book("Myths", "km", 3, 2, "សួនតូច")) +
    batch("B", 2, book("Myths", "zh", 1, 3, "山谷新版")), catalog);
  assert.equal(ledger.books().length, 2);
  const zh = ledger.books().find(row => row.language === "zh")!;
  const km = ledger.books().find(row => row.language === "km")!;
  assert.deepEqual([zh.total, zh.edition, zh.title], [8, 3, "山谷新版"]);
  assert.deepEqual([km.total, km.edition, km.title], [3, 2, "សួនតូច"]);
  // 同书号同语种：版次倒退或同版异名都留待核
  const base = batch("A", 1, book("Myths", "zh", 7, 2, "山谷"));
  const checks = [
    [batch("B", 2, book("Myths", "zh", 1, 1, "山谷")), "book_order"],
    [batch("B", 2, book("Myths", "zh", 1, 2, "异名")), "book_identity"],
  ];
  for (const [lines, code] of checks) {
    assert.throws(() => load(base + lines, catalog),
      (error: unknown) => error instanceof InputError && error.code === code);
  }
});

test("所指不明或过期所指的记录整批留待核，不改书目来源库存与可发额度", async () => {
  const { catalog } = await samples();
  await temp(async dir => {
    const good = batch("A", 1, book("Myths", "zh", 7, 2, "山谷") + move("send", "R", 5) + move("receive", "R", 2));
    const baseline = await scanFile(await place(dir, "good", good), catalog, 7, true);
    assert.equal(baseline.fault, null);
    const variants: [string, string][] = [
      ["unknown_language", move("receive", "R", 1) + '<book sku="X" language="fr" copies="1" edition="1">t</book>'],
      ["stale_reference", move("receive", "R", 1) + move("return", "R", 4)],
      ["missing_reference", move("receive", "R", 1) + move("receive", "Ghost", 1)],
      ["missing_stock", move("receive", "R", 1) + move("send", "S", 1, "sun", "zh", "Absent")],
    ];
    for (const [name, lines] of variants) {
      const report = await scanFile(await place(dir, name, good + batch("B", 2, lines)), catalog, 7, true);
      assert.ok(report.fault, name);
      assert.equal(report.committed, baseline.committed, name);
      assert.deepEqual(report.ledger.books(), baseline.ledger.books(), name);
      assert.deepEqual(report.ledger.tickets(), baseline.ledger.tickets(), name);
      assert.deepEqual(report.ledger.history(), baseline.ledger.history(), name);
      assert.equal(report.ledger.occupancy("sun", "zh"), 5, name);
    }
  });
});

test("带组合字符的同版增补可补登，冲突增补标明原因且原出处保留", async () => {
  const { catalog } = await samples();
  await temp(async dir => {
    const first = batch("A", 1, book("Myths", "zh", 5, 2, NFC) + move("send", "R", 2));
    const supplement = batch("B", 2, book("Myths", "zh", 1, 2, NFD));
    const file = await place(dir, "nfc", first + supplement);
    const report = await scanFile(file, catalog, 1, true);
    assert.equal(report.fault, null);
    const [stock] = report.ledger.books();
    assert.equal(stock.total, 6, "同版增补的份数累加");
    assert.equal(stock.edition, 2);
    assert.equal(stock.title, NFC, "书名按规范化后的同一含义登记");
    // 当前出处指向增补段的原始字节（组合字符原样保留）
    const content = await readFile(file);
    assert.equal(content.subarray(stock.proof.bytes.from, stock.proof.bytes.to).toString(), NFD);
    // 过去给出的简介仍可查：旧书名范围反查到首个批次
    const at = Buffer.from(first).indexOf(NFC);
    const found = trace(report.ledger, { from: at, to: at + Buffer.byteLength(NFC) });
    assert.deepEqual(found.batches.map(row => row.batch), ["A"]);
    assert.deepEqual(found.books, []);
    // 先发出的调拨回执仍指向首个批次里的原记录
    const [ticket] = report.ledger.tickets();
    assert.ok(ticket.proof.bytes.to <= Buffer.byteLength(first));
    // 同版异名的增补：标明原因，已登记出处不变
    await appendFile(file, batch("C", 3, book("Myths", "zh", 1, 2, "完全不同的书")));
    const after = await scanFile(file, catalog, 1, true);
    assert.equal(after.fault?.code, "book_identity");
    assert.equal(after.committed, report.committed);
    assert.deepEqual(after.ledger.books(), report.ledger.books());
    assert.deepEqual(after.ledger.tickets(), report.ledger.tickets());
  });
});

test("逐字节与整段读出的回执标签一致，残缺增补不影响已交付材料", async () => {
  const { catalog } = await samples();
  await temp(async dir => {
    const data = batch("A", 1, book("Myths", "zh", 5, 2, NFC) + book("Garden", "km", 3, 1, "សួនតូច") +
        move("send", "R", 3) + move("receive", "R", 1)) +
      batch("B", 2, book("Myths", "zh", 1, 2, NFD) + move("return", "R", 1));
    const file = await place(dir, "labels", data);
    const result = await compareReads(file, catalog, [1, 5, 4096]);
    assert.equal(result.match, true);
    const statuses = async (width: number) =>
      (await scanFile(file, catalog, width, true)).ledger.tickets().map(ticketStatus);
    assert.deepEqual(await statuses(1), await statuses(4096));
    assert.deepEqual(await statuses(1), ["partial"]);
    // 截断的增补说明：停止原因一致，已交付的库存与回执不变
    await appendFile(file, '<batch source="donor" id="C" edition="3" date="2026-12-06"><book sku="Myths" lang');
    const cut = await compareReads(file, catalog, [1, 9, 4096]);
    assert.equal(cut.match, true);
    assert.equal(cut.results[0].fault?.code, "truncated");
    const partial = await scanFile(file, catalog, 4096, true);
    assert.equal(partial.ledger.books().length, 2);
    assert.deepEqual(partial.ledger.tickets().map(row => [row.total, row.received, row.cancelled]), [[3, 1, 1]]);
    assert.equal(partial.ledger.occupancy("sun", "zh"), 2);
  });
});
