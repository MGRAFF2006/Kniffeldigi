// Cloudflare Workers Builds deployt sonst jeden gepushten Branch auf den Produktions-Worker
// mit der Produktions-D1. Ein Fehler hier bricht wrangler vor dem Upload ab.
// Außerhalb von Workers Builds (lokal, GitHub Actions) tut die Prüfung nichts.
const { WORKERS_CI, WORKERS_CI_BRANCH } = process.env;

if (WORKERS_CI && WORKERS_CI_BRANCH !== 'main') {
  console.error(`Kein Deployment: Branch „${WORKERS_CI_BRANCH}“ ist nicht main.`);
  process.exit(1);
}
