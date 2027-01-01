import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { command, offHostClient, succeeded } from "./backup";
import { drillCutover } from "./drill-cutover";
import { restoreFixture } from "./restore";

const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

export function disasterRecovery() {
  const fixture = restoreFixture({ separateSourceFiles: true });
  const { recovery, root, workspace } = fixture;
  try {
    const { bin, client, env: remote } = offHostClient(recovery);
    const sourceEnv = { ...fixture.sourceEnvironment, ...remote, BACKUP_CLIENT_DIRECTORY: client };
    const config = join(root, "deployment.env");
    const baseline = join(recovery.directory, "independent-baseline.json");
    mkdirSync(root);
    writeFileSync(config, "DEPLOYMENT_VERSION=test-release\n");
    // Adapt the disposable source database and Django commands to the capture script's Compose calls.
    writeFileSync(join(bin, "docker"), `#!/bin/bash
set -euo pipefail
shift 3
while [[ $1 == -f ]]; do shift 2; done
case $1 in
  config) .venv/bin/python -c 'import json, os; print(json.dumps({"services": {"django": {"environment": {
      "DEPLOYMENT_VERSION": "test-release", "PRIVATE_DOCUMENT_ROOT": os.environ["PRIVATE_DOCUMENT_ROOT"],
  }}}}))' ;;
  ps) printf '%s\\n' django postgres ;;
  stop|start) ;;
  exec)
    if [[ $3 == django ]]; then
      echo test-release
    else
      pg_dump -Fc -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" "$DB_NAME"
    fi ;;
  run) .venv/bin/python manage.py backup_documents ;;
  *) exit 77 ;;
esac
`, { mode: 0o700 });
    const realKiri = String(succeeded(command("which", ["kiri"]))).trim();
    const restoreLog = join(recovery.directory, "restore.stderr");
    const restoreBin = join(recovery.directory, "restore-bin");
    mkdirSync(restoreBin);
    // Drop only the unpacked working file immediately before isolated validation.
    writeFileSync(join(restoreBin, "kiri"), `#!/bin/bash
set -euo pipefail
exec 2>> "$DRILL_RESTORE_LOG"
if [[ $1 == run && " $* " == *' restore_records '* ]]; then
  rm -- "$DRILL_MISSING_FILE"
fi
exec "$DRILL_REAL_KIRI" "$@"
`, { mode: 0o700 });

    fixture.seed(`
from hashlib import sha256
from pathlib import Path
from zipfile import ZipFile
from django.contrib.auth import get_user_model
from access.models import Customer
from orders.models import FileReference, Order
from payments.models import PaymentObligation
from quotes.models import Quote
from wallet.services import grant_credit

get_user_model().objects.create_superuser("${fixture.manager}", password="synthetic")
owner = Customer.objects.create(telegram_id=92120901)
for label in ("intact", "deleted", "gap"):
    path = Path("${root}") / f"{label}.zip"
    with ZipFile(path, "w") as archive:
        archive.writestr("synthetic.txt", "Synthetic delivery for " + label)
    data = path.read_bytes()
    order = Order.objects.create(customer=owner, reference=label, state="delivered")
    quote = Quote.objects.create(order=order, option="rush", total=801, duration=3)
    PaymentObligation.objects.create(quote=quote, kind="deposit", amount=401, status="paid")
    PaymentObligation.objects.create(quote=quote, kind="final_payment", amount=400, status="paid")
    FileReference.objects.create(order=order, reference=label, purpose="archive",
        storage_path=path, checksum=sha256(data).hexdigest(), size=len(data))
grant_credit(owner, source_reference="drill-credit", amount=25, offering_scope=[])
`);
    writeFileSync(baseline, JSON.stringify({
      intactHash: digest(join(root, "intact.zip")), quoteSplits: "401,400;401,400;401,400", walletTotal: 25,
    }));

    function capture() {
      const report = JSON.parse(String(succeeded(command(".venv/bin/python", ["deploy/backup.py", "capture",
        "--env-file", config, "--client", client], { env: sourceEnv }))));
      const latest = readdirSync(recovery.store).filter((name) => name.endsWith(".zip.gpg")).sort().at(-1)!;
      copyFileSync(join(recovery.store, latest), fixture.archive);
      return report.cutoff as string;
    }

    function deleteDocument() {
      fixture.seed(`
from django.contrib.auth import get_user_model
from orders.models import FileReference
from orders.retention import delete_retained_document
delete_retained_document(FileReference.objects.get(reference="deleted").pk,
    actor=get_user_model().objects.get(username="${fixture.manager}"),
    correlation_key="disaster-drill-delete", reason="synthetic deletion")
`, sourceEnv);
      expect(existsSync(join(root, "deleted.zip"))).toBe(false);
    }

    function exerciseFreshness(originalCutoff: string) {
      const probe = (hours: number) => {
        // Keep the probe beyond the boundary when JavaScript truncates cutoff microseconds.
        const now = new Date(Date.parse(originalCutoff) + hours * 3_600_000 + 1).toISOString();
        const result = recovery.receiver(["status", "--now", now]);
        return { exit: result.status, ...JSON.parse(String(result.stdout)) };
      };
      const warning = probe(20);
      const stale = probe(24);
      expect(warning.state).toBe("warning");
      expect(stale.state).toBe("stale");
      const cutoff = capture();
      const rerun = recovery.receiver(["status"]);
      const latest = JSON.parse(String(rerun.stdout));
      const freshnessUnit = readFileSync("deploy/systemd/openscience-backup-freshness.service", "utf8");
      const alertUnit = readFileSync("deploy/systemd/openscience-backup-alert@.service", "utf8");
      return { cutoff, freshness: {
        warning_exit: warning.exit, warning_age_seconds: warning.age_seconds,
        stale_exit: stale.exit, stale_age_seconds: stale.age_seconds, rerun_exit: rerun.status,
        alert_route_verified: freshnessUnit.includes("OnFailure=openscience-backup-alert@%p.service")
          && alertUnit.includes("logger -p daemon.alert"),
        new_cutoff_verified: latest.state === "healthy" && latest.cutoff === cutoff
          && Date.parse(cutoff) > Date.parse(originalCutoff),
      } };
    }

    function loseSourceAndRestore() {
      const incident = new Date().toISOString();
      succeeded(fixture.dropSource());
      rmSync(root, { recursive: true });
      const recoveryStart = new Date().toISOString();
      const result = fixture.restore([], {
        PATH: `${restoreBin}:${process.env.PATH}`, DRILL_REAL_KIRI: realKiri, DRILL_RESTORE_LOG: restoreLog,
        DRILL_MISSING_FILE: join(workspace, "documents", "gap.zip"),
      });
      if (result.status !== 0 && existsSync(restoreLog)) {
        result.stderr = Buffer.concat([result.stderr, readFileSync(restoreLog)]);
      }
      const report = JSON.parse(String(succeeded(result)));
      const expected = JSON.parse(readFileSync(baseline, "utf8"));
      const { database } = fixture.isolation();
      const network = String(succeeded(command("kiri", ["inspect", "--format", "{{.HostConfig.NetworkMode}}", database]))).trim();
      const gap = fixture.query("SELECT id || ':' || available FROM orders_filereference WHERE reference='gap'");
      const gapFlagged = report.documents.exceptions.some(
        (entry: { file_reference_id: number; issue: string }) => gap === `${entry.file_reference_id}:false` && entry.issue === "document_missing",
      );
      const splits = fixture.query(`
SELECT string_agg(split, ';' ORDER BY id) FROM (
  SELECT q.id, string_agg(p.amount::text, ',' ORDER BY p.kind) AS split
  FROM quotes_quote q JOIN payments_paymentobligation p ON p.quote_id=q.id
  JOIN orders_order o ON o.id=q.order_id WHERE o.reference IN ('intact', 'deleted', 'gap') GROUP BY q.id
) AS splits`);
      return {
        incident, recoveryStart,
        lostFiles: report.documents.exceptions.filter((entry: { issue: string }) => entry.issue === "document_missing").length,
        checks: {
          writes_paused: fixture.query("SHOW transaction_read_only") === "on" && report.isolation.application_writes === false,
          polling_paused: network === "none" && report.isolation.polling === false,
          outbound_paused: network === "none" && report.isolation.dispatch === false && report.isolation.outbound_sends === false,
          deletion_enforced: fixture.query(`
SELECT count(*) FROM orders_documentdeletion d JOIN orders_filereference f ON f.id=d.file_reference_id
WHERE f.reference='deleted' AND NOT f.available`) === "1" && !existsSync(join(workspace, "documents", "deleted.zip")),
          intact_hash_verified: digest(join(workspace, "documents", "intact.zip")) === expected.intactHash,
          gap_flagged: gapFlagged,
          quote_splits_verified: splits === expected.quoteSplits && report.quotes.exceptions.length === 0,
          wallet_baseline_verified: report.wallet.available === expected.walletTotal && report.wallet.exceptions.length === 0,
        },
      };
    }

    return { ...fixture, capture, deleteDocument, exerciseFreshness, loseSourceAndRestore, ...drillCutover(fixture, baseline) };
  } catch (error) {
    fixture.cleanup();
    throw error;
  }
}
