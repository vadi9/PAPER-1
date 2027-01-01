import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const isProd = process.env.NODE_ENV === 'production';

// Shared server-side Gemini client
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
});

const MARKET_ALLOWLIST: Record<string, { yahooSymbol: string; label: string; sourceId: string }> = {
  NIFTY50: { yahooSymbol: '^NSEI', label: 'NIFTY 50 Index', sourceId: 'SRC-NIFTY50' },
  BANKNIFTY: { yahooSymbol: '^NSEBANK', label: 'BANK NIFTY Index', sourceId: 'SRC-BANKNIFTY' },
  INDIAVIX: { yahooSymbol: '^INDIAVIX', label: 'India VIX', sourceId: 'SRC-INDIAVIX' },
  SENSEX: { yahooSymbol: '^BSESN', label: 'BSE SENSEX', sourceId: 'SRC-SENSEX' },
  NIFTYIT: { yahooSymbol: '^CNXIT', label: 'NIFTY IT', sourceId: 'SRC-NIFTYIT' },
  NIFTYAUTO: { yahooSymbol: '^CNXAUTO', label: 'NIFTY Auto', sourceId: 'SRC-NIFTYAUTO' },
  NIFTYPHARMA: { yahooSymbol: '^CNXPHARMA', label: 'NIFTY Pharma', sourceId: 'SRC-NIFTYPHARMA' },
  NIFTYFMCG: { yahooSymbol: '^CNXFMCG', label: 'NIFTY FMCG', sourceId: 'SRC-NIFTYFMCG' },
  NIFTYMETAL: { yahooSymbol: '^CNXMETAL', label: 'NIFTY Metal', sourceId: 'SRC-NIFTYMETAL' },
  NIFTYENERGY: { yahooSymbol: '^CNXENERGY', label: 'NIFTY Energy', sourceId: 'SRC-NIFTYENERGY' },
  SP500: { yahooSymbol: '^GSPC', label: 'S&P 500', sourceId: 'SRC-SP500' },
  NASDAQ: { yahooSymbol: '^IXIC', label: 'NASDAQ Composite', sourceId: 'SRC-NASDAQ' },
  CBOEVIX: { yahooSymbol: '^VIX', label: 'CBOE VIX', sourceId: 'SRC-CBOEVIX' },
  NIKKEI225: { yahooSymbol: '^N225', label: 'Nikkei 225', sourceId: 'SRC-NIKKEI225' },
  FTSE100: { yahooSymbol: '^FTSE', label: 'FTSE 100', sourceId: 'SRC-FTSE100' },
  HANGSENG: { yahooSymbol: '^HSI', label: 'Hang Seng Index', sourceId: 'SRC-HANGSENG' },
  USDINR: { yahooSymbol: 'INR=X', label: 'USD / INR Exchange Rate', sourceId: 'SRC-USDINR' },
  GOLD: { yahooSymbol: 'GC=F', label: 'Gold Futures', sourceId: 'SRC-GOLD' },
  CRUDEOIL: { yahooSymbol: 'CL=F', label: 'WTI Crude Oil Futures', sourceId: 'SRC-CRUDEOIL' },
  BTCUSD: { yahooSymbol: 'BTC-USD', label: 'Bitcoin / USD', sourceId: 'SRC-BTCUSD' },
};

const SAFE_TICKER_RE = /^[A-Z0-9^.\-=]{1,20}$/;

function sanitizeTicker(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toUpperCase();
  if (!SAFE_TICKER_RE.test(normalized)) return null;
  return normalized;
}

function sanitizeLabel(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.trim().replace(/\s+/g, ' ').slice(0, 80);
  return cleaned || fallback;
}

function extractUrlCitations(interaction: {
  steps?: Array<{
    type?: string;
    content?: Array<{
      type?: string;
      annotations?: Array<{ type?: string; url?: string; title?: string }>;
    }>;
  }>;
}): Array<{ url: string; title: string }> {
  const citationMap = new Map<string, { url: string; title: string }>();
  for (const step of interaction.steps ?? []) {
    if (step.type === 'model_output') {
      for (const block of step.content ?? []) {
        if (block.type === 'text') {
          for (const ann of block.annotations ?? []) {
            if (ann.type === 'url_citation' && typeof ann.url === 'string' && /^https?:\/\//i.test(ann.url)) {
              if (!citationMap.has(ann.url)) {
                citationMap.set(ann.url, {
                  url: ann.url,
                  title: typeof ann.title === 'string' && ann.title.trim() ? ann.title.trim() : ann.url,
                });
              }
            }
          }
        }
      }
    }
  }
  return Array.from(citationMap.values()).slice(0, 10);
}

async function probeYahooSymbol(symbol: string): Promise<{
  verified: boolean;
  exchange?: string;
  currency?: string;
  shortName?: string;
}> {
  const url = new URL(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}`);
  url.searchParams.set('range', '5d');
  url.searchParams.set('interval', '1d');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3500);
  try {
    const res = await fetch(url.toString(), {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; VolRegimeResearchLab/1.0)',
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (!res.ok) return { verified: false };
    const payload = (await res.json()) as {
      chart?: {
        result?: Array<{
          timestamp?: number[];
          meta?: { exchangeName?: string; currency?: string; shortName?: string; longName?: string };
        }>;
      };
    };
    const r = payload.chart?.result?.[0];
    if (!r || !Array.isArray(r.timestamp) || r.timestamp.length === 0) return { verified: false };
    return {
      verified: true,
      exchange: r.meta?.exchangeName,
      currency: r.meta?.currency,
      shortName: r.meta?.shortName || r.meta?.longName,
    };
  } catch {
    return { verified: false };
  } finally {
    clearTimeout(timeout);
  }
}

const SYSTEM_INSTRUCTION = `You are the Personal Quantitative Finance Research Assistant inside VolRegime Lab supporting an independent research paper ("Regime-Adaptive Volatility Forecasting Using Machine Learning, Market Regime Detection and Selective Forgetting").

Strict Integrity Rules:
1. NEVER fabricate DOIs, papers, dataset numbers, QLIKE/MAE/RMSE values, p-values, or experimental outcomes.
2. When asked to find papers, datasets, or CSV download URLs, use Google Search grounding and return real, verified titles, authors, years, venues, and URLs.
3. Explicitly note when a source requires verification or manual download (e.g., official Nifty Indices / NSE CSVs vs. Yahoo Finance mirrors).
4. Strictly distinguish online learning, adaptive learning, concept drift, selective forgetting, and formal machine unlearning (never claim formal machine unlearning).
5. Always enforce chronological walk-forward validation and causal filtered HMM probabilities (never smoothed probabilities for forecasting).
6. Explain mathematical and econometric concepts clearly for an undergraduate researcher without compromising technical rigor.`;

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      aiConfigured: Boolean(process.env.GEMINI_API_KEY),
    });
  });

  // Personal AI Research Assistant (with Google Search Grounding)
  app.post('/api/ai/assistant', async (req: Request, res: Response) => {
    try {
      if (!process.env.GEMINI_API_KEY) {
        res.status(503).json({
          error: 'GEMINI_API_KEY is not configured in the server environment. Please check Settings > Secrets.',
        });
        return;
      }

      const { prompt, context, history } = req.body ?? {};
      if (typeof prompt !== 'string' || !prompt.trim()) {
        res.status(400).json({ error: 'Prompt must be a non-empty string.' });
        return;
      }
      if (prompt.length > 4000) {
        res.status(400).json({ error: 'Prompt is too long (max 4,000 characters).' });
        return;
      }

      const safeContext = typeof context === 'string' ? context.slice(0, 2500) : '';
      const historyBlock = Array.isArray(history)
        ? history
            .slice(-6)
            .filter(
              (m: unknown): m is { role: string; text: string } =>
                typeof m === 'object' &&
                m !== null &&
                typeof (m as { role?: unknown }).role === 'string' &&
                typeof (m as { text?: unknown }).text === 'string'
            )
            .map((m) => `${m.role === 'user' ? 'Researcher' : 'Assistant'}: ${m.text.slice(0, 1200)}`)
            .join('\n')
        : '';

      const combinedInput = [
        safeContext ? `Current Workspace Context:\n${safeContext}` : '',
        historyBlock ? `Recent Conversation:\n${historyBlock}` : '',
        `Current Request:\n${prompt.trim()}`,
      ]
        .filter(Boolean)
        .join('\n\n');

      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        input: combinedInput,
        system_instruction: SYSTEM_INSTRUCTION,
        tools: [{ type: 'google_search' }],
        store: false,
      });

      const answer = interaction.output_text?.trim() || 'No text response returned. Try rephrasing your research query.';

      res.json({
        answer,
        sources: extractUrlCitations(interaction as Parameters<typeof extractUrlCitations>[0]),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unexpected server error while querying AI assistant.';
      const status = msg.includes('429') || msg.toLowerCase().includes('quota') ? 429 : 500;
      res.status(status).json({ error: msg });
    }
  });

  // AI Dataset Finder — Grounded search returning verified, fetchable Yahoo Finance symbols
  app.post('/api/data/search-dataset', async (req: Request, res: Response) => {
    try {
      if (!process.env.GEMINI_API_KEY) {
        res.status(503).json({
          error: 'GEMINI_API_KEY is not configured in the server environment. Please check Settings > Secrets.',
        });
        return;
      }

      const { query } = req.body ?? {};
      if (typeof query !== 'string' || !query.trim()) {
        res.status(400).json({ error: 'Search query must be a non-empty string.' });
        return;
      }
      if (query.length > 300) {
        res.status(400).json({ error: 'Search query is too long (max 300 characters).' });
        return;
      }

      const datasetSystemPrompt = `You are a quantitative finance dataset discovery assistant.
Given a researcher's request, identify up to 6 real, actively traded Yahoo Finance daily historical symbols suitable for volatility forecasting, regime-detection, or cross-market robustness testing.
Rules:
1. Use Google Search grounding to verify exact Yahoo Finance ticker symbols (e.g., NSE stocks end in ".NS", BSE in ".BO", indices start with "^", FX ends in "=X", futures end in "=F", crypto like "BTC-USD").
2. Never invent symbols.
3. Return ONLY a valid JSON object matching this exact structure (no markdown fences, no extra prose):
{
  "summary": "1 concise sentence explaining the suggested dataset set",
  "datasets": [
    {
      "symbol": "RELIANCE.NS",
      "name": "Reliance Industries Ltd",
      "assetClass": "Indian Equity",
      "region": "India",
      "rationale": "Short 1-sentence reason this series is useful for volatility/regime analysis"
    }
  ]
}`;

      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        input: `Find real Yahoo Finance daily historical datasets matching: "${query.trim()}"`,
        system_instruction: datasetSystemPrompt,
        tools: [{ type: 'google_search' }],
        store: false,
      });

      const rawText = interaction.output_text?.trim() || '';
      const jsonCandidate = rawText
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/```\s*$/i, '')
        .trim();

      // Extract outermost JSON object defensively if surrounding text was included
      const startIdx = jsonCandidate.indexOf('{');
      const endIdx = jsonCandidate.lastIndexOf('}');
      if (startIdx === -1 || endIdx <= startIdx) {
        res.status(502).json({
          error: 'Could not parse structured dataset suggestions from AI response. Try a more specific market query.',
        });
        return;
      }

      let parsed: {
        summary?: string;
        datasets?: Array<{
          symbol?: unknown;
          name?: unknown;
          assetClass?: unknown;
          region?: unknown;
          rationale?: unknown;
        }>;
      };
      try {
        parsed = JSON.parse(jsonCandidate.slice(startIdx, endIdx + 1));
      } catch {
        res.status(502).json({
          error: 'AI response returned malformed JSON. Please retry your search query.',
        });
        return;
      }

      const rawItems = Array.isArray(parsed.datasets) ? parsed.datasets.slice(0, 8) : [];
      const seen = new Set<string>();
      const cleanedCandidates: Array<{
        symbol: string;
        name: string;
        assetClass: string;
        region: string;
        rationale: string;
      }> = [];

      for (const item of rawItems) {
        const sym = sanitizeTicker(item.symbol);
        if (!sym || seen.has(sym)) continue;
        seen.add(sym);
        cleanedCandidates.push({
          symbol: sym,
          name: sanitizeLabel(item.name, sym),
          assetClass: sanitizeLabel(item.assetClass, 'Market Series'),
          region: sanitizeLabel(item.region, 'Global'),
          rationale:
            typeof item.rationale === 'string' && item.rationale.trim()
              ? item.rationale.trim().slice(0, 220)
              : 'Historical daily series suitable for volatility forecasting.',
        });
      }

      // Live-verify each suggested ticker against Yahoo Finance so users only get working symbols
      const probed = await Promise.all(
        cleanedCandidates.map(async (c) => {
          const check = await probeYahooSymbol(c.symbol);
          return {
            ...c,
            verified: check.verified,
            exchange: check.exchange || c.region,
            currency: check.currency || undefined,
            name: check.shortName ? sanitizeLabel(check.shortName, c.name) : c.name,
          };
        })
      );

      res.json({
        summary:
          typeof parsed.summary === 'string' && parsed.summary.trim()
            ? parsed.summary.trim().slice(0, 280)
            : `Found ${probed.filter((p) => p.verified).length} verified daily series for "${query.trim()}".`,
        results: probed.sort((a, b) => Number(b.verified) - Number(a.verified)).slice(0, 6),
        sources: extractUrlCitations(interaction as Parameters<typeof extractUrlCitations>[0]),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unexpected server error during dataset discovery.';
      const status = msg.includes('429') || msg.toLowerCase().includes('quota') ? 429 : 500;
      res.status(status).json({ error: msg });
    }
  });

  // Safe historical daily CSV fetcher (allowlisted catalog OR validated Yahoo Finance ticker symbol)
  app.post('/api/data/fetch-market', async (req: Request, res: Response) => {
    try {
      const { indexKey, customSymbol, label, startDate, endDate, yearsBack } = req.body ?? {};

      let yahooSymbol: string;
      let displayLabel: string;
      let sourceId: string;
      let fileSlug: string;

      if (typeof indexKey === 'string' && indexKey in MARKET_ALLOWLIST) {
        const spec = MARKET_ALLOWLIST[indexKey];
        yahooSymbol = spec.yahooSymbol;
        displayLabel = spec.label;
        sourceId = spec.sourceId;
        fileSlug = indexKey.toLowerCase();
      } else if (customSymbol !== undefined) {
        const safeSym = sanitizeTicker(customSymbol);
        if (!safeSym) {
          res.status(400).json({
            error: 'Invalid ticker format. Use standard Yahoo symbols (e.g., RELIANCE.NS, ^GSPC, BTC-USD, GC=F).',
          });
          return;
        }
        yahooSymbol = safeSym;
        displayLabel = sanitizeLabel(label, safeSym);
        sourceId = 'SRC-CUSTOM';
        fileSlug = safeSym.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'custom';
      } else {
        res.status(400).json({
          error: 'Provide a valid catalog indexKey or a validated Yahoo Finance ticker symbol.',
        });
        return;
      }

      const endObj =
        typeof endDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(endDate)
          ? new Date(`${endDate}T23:59:59Z`)
          : new Date();
      const endStr = endObj.toISOString().slice(0, 10);

      let startStr: string;
      if (yearsBack === 'max') {
        startStr = '2007-01-01';
      } else if (typeof yearsBack === 'number' && Number.isFinite(yearsBack)) {
        const clampedYears = Math.max(1, Math.min(20, Math.round(yearsBack)));
        const startObj = new Date(endObj);
        startObj.setUTCFullYear(startObj.getUTCFullYear() - clampedYears);
        startStr = startObj.toISOString().slice(0, 10);
      } else if (typeof startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
        startStr = startDate;
      } else {
        const startObj = new Date(endObj);
        startObj.setUTCFullYear(startObj.getUTCFullYear() - 10);
        startStr = startObj.toISOString().slice(0, 10);
      }

      const period1 = Math.floor(new Date(`${startStr}T00:00:00Z`).getTime() / 1000);
      const period2 = Math.floor(new Date(`${endStr}T23:59:59Z`).getTime() / 1000);
      if (!Number.isFinite(period1) || !Number.isFinite(period2) || period2 <= period1) {
        res.status(400).json({ error: 'Invalid date range.' });
        return;
      }

      // Strictly locked to Yahoo Finance HTTPS chart endpoint (no user-supplied hosts or URLs)
      const url = new URL(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol)}`);
      url.searchParams.set('period1', String(period1));
      url.searchParams.set('period2', String(period2));
      url.searchParams.set('interval', '1d');
      url.searchParams.set('includeAdjustedClose', 'true');

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 12000);

      const upstream = await fetch(url.toString(), {
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; VolRegimeResearchLab/1.0)',
          Accept: 'application/json',
        },
        signal: controller.signal,
      }).finally(() => clearTimeout(timeout));

      if (!upstream.ok) {
        res.status(502).json({
          error: `No daily history available for "${yahooSymbol}" (HTTP ${upstream.status}). Check the symbol or upload an official CSV.`,
        });
        return;
      }

      const payload = (await upstream.json()) as {
        chart?: {
          result?: Array<{
            meta?: { shortName?: string; longName?: string; exchangeName?: string };
            timestamp?: number[];
            indicators?: {
              quote?: Array<{
                open?: Array<number | null>;
                high?: Array<number | null>;
                low?: Array<number | null>;
                close?: Array<number | null>;
                volume?: Array<number | null>;
              }>;
              adjclose?: Array<{ adjclose?: Array<number | null> }>;
            };
          }>;
          error?: { description?: string };
        };
      };

      const result = payload.chart?.result?.[0];
      if (!result || !Array.isArray(result.timestamp) || result.timestamp.length === 0) {
        res.status(404).json({
          error:
            payload.chart?.error?.description ||
            `No historical rows returned for "${yahooSymbol}". Try another ticker or upload a CSV manually.`,
        });
        return;
      }

      const resolvedName =
        sourceId === 'SRC-CUSTOM' && displayLabel === yahooSymbol && (result.meta?.shortName || result.meta?.longName)
          ? sanitizeLabel(result.meta.shortName || result.meta.longName, yahooSymbol)
          : displayLabel;

      const quote = result.indicators?.quote?.[0] ?? {};
      const adjClose = result.indicators?.adjclose?.[0]?.adjclose ?? [];
      const lines = ['Date,Open,High,Low,Close,Volume'];
      let validCount = 0;

      for (let i = 0; i < result.timestamp.length; i++) {
        const ts = result.timestamp[i];
        const c = adjClose[i] ?? quote.close?.[i];
        if (typeof ts !== 'number' || typeof c !== 'number' || !Number.isFinite(c) || c <= 0) continue;
        const date = new Date(ts * 1000).toISOString().slice(0, 10);
        const o = quote.open?.[i];
        const h = quote.high?.[i];
        const l = quote.low?.[i];
        const v = quote.volume?.[i];
        lines.push(
          [
            date,
            typeof o === 'number' && Number.isFinite(o) ? o.toFixed(2) : '',
            typeof h === 'number' && Number.isFinite(h) ? h.toFixed(2) : '',
            typeof l === 'number' && Number.isFinite(l) ? l.toFixed(2) : '',
            c.toFixed(2),
            typeof v === 'number' && Number.isFinite(v) ? String(Math.round(v)) : '',
          ].join(',')
        );
        validCount++;
      }

      if (validCount < 50) {
        res.status(422).json({
          error: `Only ${validCount} valid daily rows returned for "${yahooSymbol}". Please pick a longer history or upload an official CSV.`,
        });
        return;
      }

      res.json({
        sourceId,
        label: resolvedName,
        yahooSymbol,
        fileName: `${fileSlug}_yahoo_${startStr}_${endStr}.csv`,
        fetchedAt: new Date().toISOString().slice(0, 10),
        provenanceNote:
          'Fetched live from public Yahoo Finance historical chart mirror (unofficial source). Cross-check against official exchange CSV exports before publication.',
        rowCount: validCount,
        csvText: lines.join('\n'),
      });
    } catch (err: unknown) {
      const msg =
        err instanceof Error && err.name === 'AbortError'
          ? 'Market data request timed out. Try again or upload a CSV manually.'
          : err instanceof Error
          ? err.message
          : 'Failed to reach market data endpoint.';
      res.status(502).json({ error: msg });
    }
  });

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
      app.get('*', (_req: Request, res: Response) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`VolRegime Research Lab server running at http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
