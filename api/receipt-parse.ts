import type { IncomingMessage, ServerResponse } from 'http';
import { GoogleGenAI, Type } from '@google/genai';

interface VercelReq extends IncomingMessage {
  body?: any;
  headers: Record<string, string | string[] | undefined>;
}

interface VercelRes extends ServerResponse {
  status: (code: number) => VercelRes;
  json: (data: any) => void;
  send: (data: any) => void;
  end: (data?: any) => any;
}

const MAX_RECEIPT_PAYLOAD_BYTES = 15 * 1024 * 1024;
const ipRateLimitMap = new Map<string, { count: number; expiresAt: number }>();

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  if (ipRateLimitMap.size > 500) {
    for (const [k, v] of ipRateLimitMap.entries()) {
      if (v.expiresAt <= now) ipRateLimitMap.delete(k);
    }
  }
  const entry = ipRateLimitMap.get(ip);
  if (!entry || entry.expiresAt <= now) {
    ipRateLimitMap.set(ip, { count: 1, expiresAt: now + 60_000 });
    return true;
  }
  if (entry.count >= 10) return false;
  entry.count += 1;
  return true;
}

function sanitizeCleanString(raw: unknown, maxLength: number): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/<[^>]*>/g, '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

async function getRequestBody(req: VercelReq): Promise<any> {
  if (req.body && typeof req.body === 'object') {
    return req.body;
  }
  if (req.body && typeof req.body === 'string') {
    if (Buffer.byteLength(req.body, 'utf8') > MAX_RECEIPT_PAYLOAD_BYTES) return null;
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (Buffer.byteLength(raw, 'utf8') > MAX_RECEIPT_PAYLOAD_BYTES) {
        req.destroy();
        resolve(null);
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

export default async function handler(req: VercelReq, res: VercelRes) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Type', 'application/json');

  if (req.method === 'OPTIONS') {
    res.statusCode = 200;
    return res.end();
  }

  if (req.method !== 'POST') {
    res.statusCode = 405;
    return res.end(JSON.stringify({ error: 'Método não permitido. Utilize POST.' }));
  }

  const clientIp =
    (typeof req.headers['x-forwarded-for'] === 'string'
      ? req.headers['x-forwarded-for'].split(',')[0].trim()
      : Array.isArray(req.headers['x-forwarded-for'])
      ? req.headers['x-forwarded-for'][0].trim()
      : req.socket?.remoteAddress) || 'global';

  if (!checkRateLimit(clientIp)) {
    res.statusCode = 429;
    return res.end(JSON.stringify({ error: 'Limite de requisições excedido. Tente novamente em instantes.' }));
  }

  try {
    const body = await getRequestBody(req);
    if (!body) {
      res.statusCode = 413;
      return res.end(JSON.stringify({ error: 'Imagem muito grande.' }));
    }

    const { base64DataUrl } = body;
    if (!base64DataUrl || typeof base64DataUrl !== 'string') {
      res.statusCode = 400;
      return res.end(JSON.stringify({ error: 'Imagem da nota fiscal ausente.' }));
    }

    let mimeType = 'image/jpeg';
    let base64Data = base64DataUrl;
    if (base64DataUrl.includes(';base64,')) {
      const parts = base64DataUrl.split(';base64,');
      mimeType = (parts[0].replace('data:', '') || 'image/jpeg').trim().toLowerCase();
      base64Data = parts[1];
    }

    if (!mimeType.startsWith('image/')) {
      res.statusCode = 400;
      return res.end(JSON.stringify({ error: 'Formato de arquivo inválido. Envie apenas imagens.' }));
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      res.statusCode = 200;
      return res.end(JSON.stringify({ items: [], warning: 'Chave GEMINI_API_KEY não configurada.' }));
    }

    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    const prompt = `Você é um leitor especialista em notas fiscais e cupons de compras no Brasil.
Analise a imagem da nota fiscal/cupom fiscal e extraia cada item individual de produto comprado.

Para cada item encontrado na nota, extraia:
1. name: Nome legível e limpo do produto em português (remova códigos numéricos confusos se houver).
2. quantity: Quantidade de unidades compradas (número positivo, mínimo 1).
3. price: Valor total do item ou preço unitário em Reais (R$) como número decimal (ex: 5.90).

Regras de análise:
- Se a imagem estiver totalmente borrada, ilegível ou NÃO for um cupom/nota fiscal de compras, retorne uma lista vazia [].
- Ignore totais gerais, troco, formas de pagamento, impostos, CNPJ, razão social e dados do consumidor.
- Foque exclusivamente na lista de itens individuais de produtos.`;

    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: {
        parts: [
          {
            inlineData: {
              mimeType,
              data: base64Data,
            },
          },
          {
            text: prompt,
          },
        ],
      },
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.ARRAY,
          description: 'Lista de produtos encontrados na nota fiscal',
          items: {
            type: Type.OBJECT,
            properties: {
              name: { type: Type.STRING, description: 'Nome legível do produto em português' },
              quantity: { type: Type.NUMBER, description: 'Quantidade comprada do produto' },
              price: { type: Type.NUMBER, description: 'Valor total ou preço do item em Reais' },
            },
            required: ['name', 'quantity', 'price'],
          },
        },
      },
    });

    let raw = response.text || '[]';
    if (raw.startsWith('```')) {
      raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    }
    const firstBracket = raw.indexOf('[');
    const lastBracket = raw.lastIndexOf(']');
    if (firstBracket !== -1 && lastBracket !== -1) {
      raw = raw.substring(firstBracket, lastBracket + 1);
    }

    const parsed = JSON.parse(raw);
    const safeItems = Array.isArray(parsed)
      ? parsed
          .filter((it: any) => it && typeof it.name === 'string' && sanitizeCleanString(it.name, 80))
          .map((it: any) => {
            const q = Number(it.quantity);
            const p = Number(it.price);
            return {
              name: sanitizeCleanString(it.name, 80),
              quantity: Number.isFinite(q) && q >= 0.001 ? Math.min(9999, Math.round(q * 1000) / 1000) : 1,
              price: Number.isFinite(p) && p >= 0 ? Math.min(99999.99, Math.round(p * 100) / 100) : 0,
            };
          })
      : [];

    res.statusCode = 200;
    return res.end(JSON.stringify({ items: safeItems }));
  } catch (err: any) {
    console.warn('Aviso na Vercel Serverless Function receipt-parse:', err?.message || err);
    res.statusCode = 200;
    return res.end(JSON.stringify({ items: [], warning: 'Não foi possível processar a nota fiscal no momento.' }));
  }
}
