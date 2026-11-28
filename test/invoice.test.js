const assert = require('node:assert/strict');
const test = require('node:test');
const invoice = require('../lib/invoice');
const orders = require('../lib/orders');
const pricing = require('../lib/pricing');
const reports = require('../lib/reports');

function recordOrder(items, coupon = '') {
  const db = { nextOrderId: 1001, orders: [] };
  const billed = pricing.computeTotals(items, coupon);
  const order = orders.add(db, { ...billed, items, coupon, date: '2021-11-15' });
  return { db, order, billed, printed: invoice.computeInvoiceFigures(order) };
}

test('invoice matches the billed total and GST for a mixed-rate order with a coupon', () => {
  const { order, printed } = recordOrder([
    { name: 'Rice', hsn: '1006', price: 640, qty: 1 },
    { name: 'Ghee', hsn: '0405', price: 260, qty: 1 }
  ], 'SAVE10');

  assert.deepEqual({ total: printed.total, tax: printed.tax }, { total: order.total, tax: order.tax });
  assert.deepEqual(printed.rows.map(row => [row.gstPercent, row.lineTax]), [[5, 28.80], [12, 28.08]]);
});

test('invoice matches billing for an undiscounted item at the default GST rate', () => {
  const { order, printed } = recordOrder([{ name: 'Item', price: 100, qty: 2 }]);

  assert.equal(order.total, 236);
  assert.deepEqual(printed, {
    subtotal: 200,
    discount: 0,
    tax: 36,
    cgst: 18,
    sgst: 18,
    total: 236,
    rows: [{
      name: 'Item', sku: '-', hsn: '-', qty: 2, price: 100,
      gstPercent: 18, line: 200, lineTax: 36
    }]
  });
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('invoice applies HSN rates to discounted lines and reconciles with the ledger', () => {
  const { db, order, billed, printed } = recordOrder([
    { name: 'Rice', hsn: '1006', price: 200, qty: 2 },
    { name: 'Ghee', hsn: '0405', price: 200, qty: 1 }
  ], 'SAVE10');

  assert.deepEqual(billed.lines.map(line => [line.gstPercent, line.discount, line.taxable, line.tax]), [
    [5, 40, 360, 18],
    [12, 20, 180, 21.60]
  ]);
  assert.deepEqual([order.subtotal, order.discount, order.tax, billed.cgst, billed.sgst, order.total],
    [600, 60, 39.60, 19.80, 19.80, 579.60]);
  assert.deepEqual(printed.rows.map(row => [row.gstPercent, row.lineTax]), [[5, 18], [12, 21.60]]);
  assert.deepEqual([printed.subtotal, printed.discount, printed.tax, printed.cgst, printed.sgst, printed.total],
    [600, 60, 39.60, 19.80, 19.80, 579.60]);

  const html = invoice.render(order);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">[^<]*39\.60<\/td>/);
  assert.match(html, /Invoice Total<\/td><td class="r">[^<]*579\.60<\/td>/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);

  const reconciliation = reports.getGstReconciliation(db);
  assert.equal(reconciliation.mismatchCount, 0);
  assert.equal(reconciliation.totalDelta, 0);
  assert.deepEqual(reconciliation.rows[0], {
    orderId: 1001, date: '2021-11-15', customer: 'Walk-in', coupon: 'SAVE10',
    ledgerSubtotal: 600, ledgerDiscount: 60, ledgerTax: 39.60, ledgerTotal: 579.60,
    invoiceDiscount: 60, invoiceTax: 39.60, invoiceTotal: 579.60,
    delta: 0, matched: true
  });
});

test('invoice respects the percentage coupon cap', () => {
  const { order, printed } = recordOrder([{ price: 2000, qty: 1 }], 'SAVE10');

  assert.deepEqual([order.discount, order.tax, order.total], [150, 333, 2183]);
  assert.deepEqual([printed.discount, printed.tax, printed.total], [150, 333, 2183]);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('invoice ignores an expired coupon when billing recorded no discount', () => {
  const { order, printed } = recordOrder([{ price: 1000, qty: 1 }], 'DIWALI20');

  assert.deepEqual([order.discount, order.tax, order.total], [0, 180, 1180]);
  assert.deepEqual([printed.discount, printed.tax, printed.total], [0, 180, 1180]);
});

test('invoice respects a flat coupon minimum subtotal', () => {
  const { order, printed } = recordOrder([{ price: 100, qty: 1 }], 'FLAT50');

  assert.deepEqual([order.discount, order.tax, order.total], [0, 18, 118]);
  assert.deepEqual([printed.discount, printed.tax, printed.total], [0, 18, 118]);
});

test('invoice accepts zero and decimal GST rates like checkout', () => {
  const { billed, printed } = recordOrder([
    { price: 100, qty: 1, gstRate: 0 },
    { price: 100, qty: 1, gstRate: 0.05 }
  ]);

  assert.deepEqual(billed.lines.map(line => [line.gstPercent, line.tax]), [[0, 0], [5, 5]]);
  assert.deepEqual(printed.rows.map(row => [row.gstPercent, row.lineTax]), [[0, 0], [5, 5]]);
  assert.equal(billed.total, 205);
  assert.equal(printed.total, 205);
});

test('invoice GST totals use the same per-line rounding as checkout', () => {
  const { billed, printed } = recordOrder([
    { price: 0.10, qty: 1, gstRate: 5 },
    { price: 0.10, qty: 1, gstRate: 5 }
  ]);

  assert.deepEqual(printed.rows.map(row => row.lineTax), [0.01, 0.01]);
  assert.deepEqual([billed.tax, billed.cgst, billed.sgst, billed.total], [0.02, 0.01, 0.01, 0.22]);
  assert.deepEqual([printed.tax, printed.cgst, printed.sgst, printed.total], [0.02, 0.01, 0.01, 0.22]);
});

test('invoice still warns when the saved total differs from the calculated total', () => {
  const { order } = recordOrder([{ price: 100, qty: 1 }]);
  order.total = 119;

  assert.match(invoice.render(order), /Accountant Reconciliation Notice:.*118\.00.*119\.00.*-[^<]*1\.00/);
});
