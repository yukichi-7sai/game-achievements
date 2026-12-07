import { existsSync, readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { configDir, historyPath, openHistory, steamConfig, type DB } from './history.mts';
import { details, detailSections, summary } from './reports.mts';
import { findAccount, openRA, raConfig, raHistoryPath } from './ra-history.mts';
import { raDetails, raSections, raSummary } from './ra-reports.mts';

process.umask(0o077);
const { name, version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true };
const id = z.int().positive();
function result(data: Record<string, unknown>) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data };
}
function readSteam(fn: (db: DB, account: string) => Record<string, unknown>) {
  if (!existsSync(join(configDir, 'steam.json'))) return result({ status: 'not_configured' });
  if (!existsSync(historyPath)) return result({ status: 'no_matching_snapshot' });
  const db = openHistory(historyPath, true);
  try {
    return result(fn(db, steamConfig().steamid));
  } finally {
    db.close();
  }
}
function readRA(fn: (db: DB, account: string) => Record<string, unknown>): Record<string, unknown> {
  const config = raConfig();
  if (!config) return { status: 'not_configured' };
  const file = process.env.RA_HISTORY_DB ?? raHistoryPath;
  if (!existsSync(file)) return { status: 'no_matching_snapshot' };
  const db = openRA(file, true);
  try {
    const account = findAccount(db, config.username);
    return account ? fn(db, account) : { status: 'no_matching_snapshot' };
  } finally {
    db.close();
  }
}

function createServer() {
  const server = new McpServer({ name, version });
  server.registerTool(
    'ra_summary',
    {
      description:
        'Read the saved RetroAchievements profile and exact JST day/week/month/year differences. Includes played games, points, unique and hardcore unlocks, awards, Want to Play, and last-observed leaderboard ranks. Beaten games are checked daily; games confirmed to have no leaderboards are skipped until a milestone or monthly recheck. Report observed_at for ranks.',
      inputSchema: { snapshot_id: id.optional(), as_of: z.iso.datetime({ offset: true }).optional() },
      annotations: readOnly,
    },
    (q) => result(readRA((db, account) => raSummary(db, account, q))),
  );
  server.registerTool(
    'ra_details',
    {
      description:
        'Read or compare saved RetroAchievements records. Select games, achievements (separate first/hardcore dates), awards, milestones, want_to_play, profile, leaderboards, or leaderboard_checks. A cached rank is only known at observed_at. Use RA snapshot IDs, optional game_id, and next_cursor.',
      inputSchema: {
        section: z.enum(raSections),
        snapshot_id: id.optional(),
        compare_to: id.optional(),
        game_id: id.optional(),
        changes_only: z.boolean().optional(),
        limit: z.int().min(1).max(100).default(25),
        cursor: z.string().max(800).optional(),
      },
      annotations: readOnly,
    },
    (q) => result(readRA((db, account) => raDetails(db, account, q))),
  );
  server.registerTool(
    'steam_summary',
    {
      description:
        'Read a saved Steam profile for briefing tasks. Returns the latest published snapshot or the requested ID/as_of, coverage, exact JST day/week/calendar-month/year comparisons, top played games and newly completed titles. Partial achievement comparisons report confirmed unlocks in observed_subset and leave the overall value null. Use the returned IDs with steam_details.',
      inputSchema: {
        snapshot_id: id.optional(),
        as_of: z.iso
          .datetime({ offset: true })
          .optional()
          .describe('Inclusive cutoff by finished time; use instead of snapshot_id.'),
      },
      annotations: readOnly,
    },
    (q) =>
      q.snapshot_id && q.as_of
        ? result({ status: 'choose_snapshot_id_or_as_of' })
        : readSteam((db, account) => summary(db, account, q)),
  );
  server.registerTool(
    'steam_details',
    {
      description:
        'Read saved Steam items or compare two snapshot IDs. Games include lifetime and last-two-week minutes, achievement counts, and portrait cover, wide cover, logo and background URLs when available. Achievements can include global unlock percentages with observation time and icon URLs. Cards refer to archived captures. Missing data can be null. Reuse next_cursor with the same section to continue.',
      inputSchema: {
        section: z.enum(detailSections),
        snapshot_id: id.optional(),
        compare_to: id.optional().describe('Earlier snapshot ID.'),
        changes_only: z.boolean().optional().describe('Defaults to true for a comparison.'),
        appid: id.optional(),
        limit: z.int().min(1).max(100).default(25),
        cursor: z.string().max(800).optional(),
      },
      annotations: readOnly,
    },
    (q) => readSteam((db, account) => details(db, account, q)),
  );
  return server;
}
const extraHosts = (process.env.GAME_MCP_ALLOWED_HOSTS ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const allowedHosts = ['localhost', '127.0.0.1', '[::1]', ...extraHosts];
const app = createMcpExpressApp({ host: '127.0.0.1', allowedHosts });
const accessToken = process.env.GAME_MCP_TOKEN;
function authorized(header: string | undefined) {
  if (!accessToken) return true;
  const expected = Buffer.from('Bearer ' + accessToken);
  const provided = Buffer.from(header ?? '');
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}
app.post('/mcp', async (req, res) => {
  const origin = req.get('origin');
  if (origin && origin !== 'http://' + req.get('host') && origin !== 'https://' + req.get('host')) {
    res.sendStatus(403);
    return;
  }
  if (!authorized(req.get('authorization'))) {
    res.set('WWW-Authenticate', 'Bearer').sendStatus(401);
    return;
  }
  const server = createServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.once('close', () => {
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch {
    if (!res.headersSent)
      res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'MCP request failed' } });
  }
});
app.all('/mcp', (_req, res) => {
  res.set('Allow', 'POST').sendStatus(405);
});
app.listen(Number(process.env.GAME_MCP_PORT ?? '18766'), '127.0.0.1');
