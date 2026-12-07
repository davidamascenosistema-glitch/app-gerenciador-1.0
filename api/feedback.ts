import type { IncomingMessage, ServerResponse } from 'http';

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

const MAX_FEEDBACK_MESSAGE_LENGTH = 1000;
const MAX_PAYLOAD_BYTES = 16 * 1024;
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
  if (entry.count >= 5) return false;
  entry.count += 1;
  return true;
}

async function getRequestBody(req: VercelReq): Promise<any> {
  if (req.body && typeof req.body === 'object') {
    return Buffer.byteLength(JSON.stringify(req.body), 'utf8') > MAX_PAYLOAD_BYTES ? null : req.body;
  }
  if (req.body && typeof req.body === 'string') {
    if (Buffer.byteLength(req.body, 'utf8') > MAX_PAYLOAD_BYTES) return null;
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
      if (Buffer.byteLength(raw, 'utf8') > MAX_PAYLOAD_BYTES) {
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
    return res.end(JSON.stringify({ error: 'Muitas requisições de feedback. Aguarde um minuto.' }));
  }

  try {
    const body = await getRequestBody(req);
    if (!body) {
      res.statusCode = 413;
      return res.end(JSON.stringify({ error: 'Payload muito grande.' }));
    }

    const { category, message, email, name, metadata } = body;
    if (!message || typeof message !== 'string' || message.trim().length === 0) {
      res.statusCode = 400;
      return res.end(JSON.stringify({ error: 'A mensagem de feedback é obrigatória.' }));
    }

    const cleanMessage = message.trim();
    if (cleanMessage.length > MAX_FEEDBACK_MESSAGE_LENGTH) {
      res.statusCode = 400;
      return res.end(
        JSON.stringify({
          error: `A mensagem de feedback deve ter no máximo ${MAX_FEEDBACK_MESSAGE_LENGTH} caracteres.`,
        })
      );
    }

    const validCategory = category || 'sugestao';
    const userEmail = typeof email === 'string' && email.trim() ? email.trim() : 'Não informado';
    const userName = typeof name === 'string' && name.trim() ? name.trim() : 'Usuário do App';
    const categoryLabels: Record<string, string> = {
      bug: '🐞 Reporte de Bug',
      sugestao: '💡 Sugestão de Melhoria',
      elogio: '⭐ Elogio / Feedback Positivo',
    };
    const categoryLabel = categoryLabels[validCategory] || 'Feedback Geral';

    const formspreeEndpoint =
      process.env.FORMSPREE_ENDPOINT ||
      (process.env.FORMSPREE_FORM_ID ? `https://formspree.io/f/${process.env.FORMSPREE_FORM_ID}` : null);

    if (formspreeEndpoint) {
      try {
        await fetch(formspreeEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            _subject: `[Lista & Compra] ${categoryLabel} de ${userName}`,
            categoria: categoryLabel,
            email: userEmail,
            nome: userName,
            mensagem: cleanMessage,
            enviadoEm: new Date().toLocaleString('pt-BR'),
            metadados: metadata || {},
          }),
        });
      } catch (formspreeErr: any) {
        console.warn('[Formspree Error]:', formspreeErr?.message || formspreeErr);
      }
    }

    res.statusCode = 200;
    return res.end(JSON.stringify({ success: true, message: 'Feedback recebido com sucesso!' }));
  } catch (err) {
    console.error('Erro na Vercel Serverless Function feedback:', err);
    res.statusCode = 500;
    return res.end(JSON.stringify({ error: 'Falha interna ao registrar feedback.' }));
  }
}
