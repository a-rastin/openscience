import { expect, test } from "vitest";
import { succeeded } from "../harness/backup";
import { restoreFixture } from "../harness/restore";

test("Restore distinguishes valid 801-Star Quote splits and Wallet balances from corrupted records", () => {
  const fixture = restoreFixture();
  try {
    fixture.seed(`
from access.models import Customer
from django.contrib.auth import get_user_model
from orders.models import Order
from payments.models import PaymentObligation
from quotes.models import Quote
from wallet.models import WalletAllocation, WalletGrant, WalletLedgerEntry

get_user_model().objects.create_superuser("${fixture.manager}", password="fixture")
for suffix, telegram_id, deposit, final, spend, held in [
    ("valid", 920120704, 401, 400, 50, 15),
    ("damaged", 920120705, 400, 401, 75, 0),
]:
    customer = Customer.objects.create(telegram_id=telegram_id, display_name="Financial fixture")
    order = Order.objects.create(customer=customer, reference="restore-quote-" + suffix)
    quote = Quote.objects.create(order=order, total=801, duration=8, option="standard")
    PaymentObligation.objects.create(quote=quote, kind="deposit", amount=deposit)
    PaymentObligation.objects.create(quote=quote, kind="final_payment", amount=final)
    grant = WalletGrant.objects.create(customer=customer, source_reference="restore-grant-" + suffix, amount=100)
    WalletLedgerEntry.objects.create(customer=customer, grant=grant, amount=100)
    allocation = WalletAllocation.objects.create(grant=grant, amount=50, attempt_reference="spent-" + suffix, status="spent")
    WalletLedgerEntry.objects.create(customer=customer, grant=grant, allocation=allocation, amount=-spend)
    if held:
        WalletAllocation.objects.create(grant=grant, amount=held, attempt_reference="held-" + suffix, status="allocated")
`);
    fixture.capture({});

    const { quotes, wallet } = JSON.parse(String(succeeded(fixture.restore())));
    const badQuote = Number(fixture.query(
      "SELECT q.id FROM quotes_quote q JOIN orders_order o ON o.id = q.order_id WHERE o.reference = 'restore-quote-damaged'"
    ));
    const badCustomer = Number(fixture.query("SELECT id FROM access_customer WHERE telegram_id = 920120705"));
    expect(fixture.query(`SELECT kind || ':' || amount FROM payments_paymentobligation WHERE quote_id != ${badQuote} ORDER BY kind`))
      .toBe("deposit:401\nfinal_payment:400");
    expect(quotes).toEqual({ checked: 2, exceptions: [{ quote_id: badQuote, issue: "quote_split_mismatch" }] });
    expect(wallet).toEqual({
      checked_customers: 2,
      available: 60,
      allocated: 15,
      exceptions: [{ customer_id: badCustomer, issue: "wallet_balance_mismatch" }],
    });
  } finally {
    fixture.cleanup();
  }
}, 120_000);
