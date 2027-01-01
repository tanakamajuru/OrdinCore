import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import swaggerUi from 'swagger-ui-express';

import path from 'path';

import { swaggerSpec } from './config/swagger';
import logger from './utils/logger';

// Routes
import authRoutes from './routes/auth.routes';
import contactRoutes from './routes/contact.routes';
import pilotApplicationsRoutes from './routes/pilotApplications.routes';
import feedbackRoutes from './routes/feedback.routes';
import pilotFeedbackRoutes from './routes/pilotFeedback.routes';
import companiesRoutes from './routes/companies.routes';
import usersRoutes from './routes/users.routes';
import housesRoutes from './routes/houses.routes';
import risksRoutes from './routes/risks.routes';
import incidentsRoutes from './routes/incidents.routes';
import incidentReviewsRoutes from './routes/incidentReviews.routes';
import governanceRoutes from './routes/governance.routes';
import helpRoutes from './routes/help.routes';
import uploadsRoutes from './routes/uploads.routes';
import pulseRoutes from './routes/pulse.routes';
import escalationsRoutes from './routes/escalations.routes';
import reportsRoutes from './routes/reports.routes';
import analyticsRoutes from './routes/analytics.routes';
import notificationsRoutes from './routes/notifications.routes';
import rolesRoutes from './routes/roles.routes';
import systemRoutes from './routes/system.routes';
import exportsRoutes from './routes/exports.routes';
import weeklyReviewsRoutes from './routes/weeklyReviews.routes';
import governanceQueriesRoutes from './routes/governanceQueries.routes';
import adminRoutes from './routes/admin.routes';
import companyAdminRoutes from './routes/companyAdmin.routes';
import billingRoutes from './routes/billing.routes';
import canonicalEvidenceRoutes from './routes/canonicalEvidence.routes';
import dailyGovernanceRoutes from './routes/dailyGovernance.routes';
import incidentReconstructionRoutes from './routes/incidentReconstruction.routes';
import thresholdEventsRoutes from './routes/thresholdEvents.routes';
import clustersRoutes from './routes/clusters.routes';
import riGovernanceRoutes from './routes/riGovernance.routes';
import directorGovernanceRoutes from './routes/directorGovernance.routes';
import actionsRoutes from './routes/actions.routes';
import governanceRhythmRoutes from './routes/governanceRhythm.routes';
import serviceUsersRoutes from './routes/serviceUsers.routes';
import notesRoutes from './routes/notes.routes';
import documentsRoutes from './routes/documents.routes';
import governanceReviewsRoutes from './routes/governanceReviews.routes';
import closureRoutes from './routes/closure.routes';
import reconstructionRoutes from './routes/reconstruction.routes';
import { directorInsightsRouter, riInsightsRouter } from './routes/directorInsights.routes';
import rm5Routes from './routes/rm5.routes';
import interventionRoutes from './routes/interventions.routes';
import effectivenessRoutes from './routes/effectiveness.routes';
import learningRoutes from './routes/learning.routes';
import governanceConfigRoutes from './routes/governanceConfig.routes';
import frozenReportsRoutes from './reporting/routes/frozen-reports.routes';
import screenAssistRoutes from './routes/screenAssist.routes';
import myWorkRoutes from './routes/myWork.routes';
import guidedWorkRoutes from './routes/guidedWork.routes';
import governanceDecisionsRoutes from './routes/governanceDecisions.routes';
import governanceWorkflowRoutes from './routes/governanceWorkflow.routes';
import orgStructureRoutes from './routes/orgStructure.routes';
import governanceStateRoutes from './routes/governanceState.routes';





const app = express();

// Behind Apache (one reverse-proxy hop) — trust exactly one proxy so req.ip is the real
// client address (needed for accurate auth rate-limiting), without trusting arbitrary
// X-Forwarded-For values.
app.set('trust proxy', 1);

// ─── Security & Parsing Middleware ────────────────────────────────────────────
// Content Security Policy (P3.11). A restrictive policy is enforced; the only relaxations
// are the inline script/style + data: URIs that Swagger UI (/api-docs) requires. This app
// serves the JSON API + docs; the web app is served separately by Apache with its own headers.
const isProd = process.env.NODE_ENV === 'production';
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", 'https:'],
      imgSrc: ["'self'", 'data:', 'https:'],
      connectSrc: ["'self'"],
      fontSrc: ["'self'", 'https:', 'data:'],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      upgradeInsecureRequests: isProd ? [] : null,
    },
  },
  crossOriginEmbedderPolicy: false,
}));

// CORS (P3.12): an EXACT, configuration-driven allow-list. No suffix / reflected-origin
// matching — a request whose Origin is not literally on the list is rejected. Development
// origins are only present outside production.
const defaultOrigins = isProd
  ? 'https://work.ordincore.co.uk,https://ordincore.co.uk,https://www.ordincore.co.uk'
  : 'http://localhost:5173,http://localhost:3000';
const allowedOrigins = (process.env.CORS_ORIGIN || defaultOrigins)
  .split(',')
  .map(o => o.trim())
  .filter(Boolean);

app.use(cors({
  origin: (origin, callback) => {
    // No Origin header = non-browser / same-origin (curl, health checks, native app,
    // server-to-server) — allowed. Browser cross-origin requests must match exactly.
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, origin);
    return callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Authorization', 'Content-Type'],
}));


// Stripe webhook needs the RAW body for signature verification, so it is mounted before the JSON
// body parser. It has its own signature-based auth (no requireAuth) and is idempotent.
app.post('/api/v1/billing/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  // Lazy import avoids loading Stripe when billing is never used.
  import('./routes/billing.routes').then(m => m.stripeWebhookHandler(req, res)).catch(() => res.status(500).end());
});

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// ─── HTTP Logging ────────────────────────────────────────────────────────────
app.use(morgan('combined', {
  stream: { write: (message) => logger.info(message.trim()) },
}));

// ─── Static Files ────────────────────────────────────────────────────────────
app.use(express.static(path.join(__dirname, '../public')));

// ─── Health Check ────────────────────────────────────────────────────────────
app.get('/health', (_, res) => {
  res.json({ success: true, data: { status: 'ok', timestamp: new Date().toISOString(), version: '1.0.0' }, meta: {} });
});

// ─── Swagger Documentation ───────────────────────────────────────────────────
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec, {
  explorer: true,
  customSiteTitle: 'Ordin Core API',
  customCss: `
    .swagger-ui .topbar { background-color: #1e293b; }
    .swagger-ui .topbar .download-url-wrapper { display: none; }
  `,
}));

// Expose raw swagger spec
app.get('/swagger.json', (_, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.send(swaggerSpec);
});

// ─── API Routes ───────────────────────────────────────────────────────────────
const API = '/api/v1';

// C-01 — captured signal evidence is served ONLY through an authenticated, tenant/site-scoped
// endpoint (uploadsRoutes), never as a public static file. Files live outside the web root.
app.use(`${API}/uploads`, uploadsRoutes);

app.use(`${API}/auth`, authRoutes);
app.use(`${API}/contact`, contactRoutes);
app.use(`${API}/pilot-applications`, pilotApplicationsRoutes);
app.use(`${API}/feedback`, feedbackRoutes);
app.use(`${API}/pilot-feedback`, pilotFeedbackRoutes);
app.use(`${API}/actions`, actionsRoutes);
app.use(`${API}/governance-rhythm`, governanceRhythmRoutes);

app.use(`${API}/companies`, companiesRoutes);
app.use(`${API}/users`, usersRoutes);
app.use(`${API}/houses`, housesRoutes);
app.use(`${API}/risks`, risksRoutes);
app.use(`${API}/incidents`, incidentsRoutes);
app.use(`${API}/incident-reviews`, incidentReviewsRoutes);
app.use(`${API}/governance`, governanceRoutes);
app.use(`${API}/help`, helpRoutes);
app.use(`${API}/pulses`, pulseRoutes);
app.use(`${API}/escalations`, escalationsRoutes);
app.use(`${API}/reports`, reportsRoutes);
app.use(`${API}/analytics`, analyticsRoutes);
app.use(`${API}/notifications`, notificationsRoutes);
app.use(`${API}/roles`, rolesRoutes);
app.use(`${API}/system`, systemRoutes);
app.use(`${API}/exports`, exportsRoutes);
app.use(`${API}/weekly-reviews`, weeklyReviewsRoutes);
app.use(`${API}/queries`, governanceQueriesRoutes);
app.use(`${API}/admin`, adminRoutes);
app.use(`${API}/company-admin`, companyAdminRoutes);
app.use(`${API}/billing`, billingRoutes);
app.use(`${API}/canonical-evidence`, canonicalEvidenceRoutes);
app.use(`${API}/daily-governance`, dailyGovernanceRoutes);
app.use(`${API}/incident-reconstructions`, incidentReconstructionRoutes);
app.use(`${API}/threshold-events`, thresholdEventsRoutes);
app.use(`${API}/clusters`, clustersRoutes);
app.use(`${API}/ri-governance`, riGovernanceRoutes);
app.use(`${API}/director-governance`, directorGovernanceRoutes);
app.use(`${API}/service-users`, serviceUsersRoutes);
app.use(`${API}/notes`, notesRoutes);
app.use(`${API}/documents`, documentsRoutes);
app.use(`${API}/governance-reviews`, governanceReviewsRoutes);
app.use(`${API}/closure`, closureRoutes);
app.use(`${API}/reconstruction`, reconstructionRoutes);
app.use(`${API}/director`, directorInsightsRouter);
app.use(`${API}/ri`, riInsightsRouter);
app.use(`${API}/rm`, rm5Routes);
app.use(`${API}/interventions`, interventionRoutes);
app.use(`${API}/effectiveness`, effectivenessRoutes);
app.use(`${API}/learning`, learningRoutes);
app.use(`${API}/governance-config`, governanceConfigRoutes);
app.use(`${API}/frozen-reports`, frozenReportsRoutes);
app.use(`${API}/screen-assist`, screenAssistRoutes);
app.use(`${API}/my-work`, myWorkRoutes);
app.use(`${API}/guided-work`, guidedWorkRoutes);
app.use(`${API}/governance-decisions`, governanceDecisionsRoutes);
app.use(`${API}/governance-workflow`, governanceWorkflowRoutes);
app.use(`${API}/org-structure`, orgStructureRoutes);
app.use(`${API}/governance-state`, governanceStateRoutes);


// ─── 404 Handler ────────────────────────────────────────────────────────────
app.use('*', (req, res) => {
  res.status(404).json({ success: false, message: `Route not found: ${req.method} ${req.originalUrl}`, errors: [] });
});

// ─── Global Error Handler ────────────────────────────────────────────────────
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  logger.error('Unhandled error', err);
  res.status(500).json({ success: false, message: 'Internal server error', errors: [] });
});

export default app;
