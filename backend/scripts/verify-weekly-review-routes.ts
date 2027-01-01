// Outstanding developer corrections (31 Dec 2026), H02: '/:id/pdf' was registered before
// '/signoff-history/pdf' and '/signoff-history/preview', so Express matched the generic id route
// first on those paths. Verifies route registration order directly against the live router, no
// HTTP server or DB needed.
import '../src/config/env';
import router from '../src/routes/weeklyReviews.routes';

function assert(cond: any, msg: string) { if (!cond) throw new Error(`FAIL: ${msg}`); console.log(`PASS: ${msg}`); }

function indexOfRoute(path: string, method: string): number {
  const stack = (router as any).stack as any[];
  return stack.findIndex(l => l.route && l.route.path === path && l.route.methods[method.toLowerCase()]);
}

const idxGenericPdf = indexOfRoute('/:id/pdf', 'get');
const idxHistoryPdf = indexOfRoute('/signoff-history/pdf', 'get');
const idxHistoryPreview = indexOfRoute('/signoff-history/preview', 'get');
const idxHistory = indexOfRoute('/signoff-history', 'get');

assert(idxGenericPdf >= 0 && idxHistoryPdf >= 0 && idxHistoryPreview >= 0 && idxHistory >= 0, 'all four routes are registered');
assert(idxHistoryPdf < idxGenericPdf, "'/signoff-history/pdf' is registered BEFORE '/:id/pdf' (H02)");
assert(idxHistoryPreview < idxGenericPdf, "'/signoff-history/preview' is registered BEFORE '/:id/pdf' (H02)");
assert(idxHistory < idxGenericPdf, "'/signoff-history' is registered BEFORE '/:id/pdf' (H02)");

console.log('\nAll checks passed.');
