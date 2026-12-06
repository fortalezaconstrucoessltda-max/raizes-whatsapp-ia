import { logger } from './logger.js';

const BASE = () =>
  `https://api.z-api.io/instances/${process.env.ZAPI_INSTANCE_ID}/token/${process.env.ZAPI_TOKEN}`;

const HEADERS = () => ({
  'Content-Type': 'application/json',
  'Client-Token': process.env.ZAPI_CLIENT_TOKEN,
});

/** Normaliza número: remove tudo que não é dígito, garante prefixo 55 */
export function normalizarFone(numero) {
  let n = String(numero).replace(/\D/g, '');
  if (!n.startsWith('55') && n.length <= 11) n = '55' + n;
  return n;
}

/** Simula pausa humana antes de começar a digitar (leitura + reação) */
async function pausaLeitura() {
  // Entre 1,2s e 4s — simula o tempo de ler a mensagem antes de responder
  const ms = 1200 + Math.floor(Math.random() * 2800);
  await new Promise(r => setTimeout(r, ms));
}

/** Simula "digitando..." antes de enviar — timing variável para parecer humano */
export async function simularDigitando(numero, mensagem) {
  await pausaLeitura();
  const phone = normalizarFone(numero);
  // Velocidade de digitação humana: 40-70 palavras/min → ~4-7 chars/sec
  const chars = mensagem.length;
  const velBase = 4 + Math.random() * 3; // chars/sec
  const segundosDigitando = Math.min(Math.max(Math.floor(chars / velBase), 2), 8);
  // Jitter adicional: ±1s para variar entre conversas
  const jitter = Math.random() > 0.5 ? 1 : -1;
  const segundosFinal = Math.max(2, segundosDigitando + jitter);
  try {
    await fetch(`${BASE()}/send-typing`, {
      method: 'POST',
      headers: HEADERS(),
      body: JSON.stringify({ phone, time: segundosFinal }),
    });
  } catch { /* silencioso — não bloqueia o envio */ }
  await new Promise(r => setTimeout(r, segundosFinal * 1000));
}

/** Envia mensagem de texto */
export async function enviarTexto(numero, mensagem) {
  const phone = normalizarFone(numero);
  try {
    const r = await fetch(`${BASE()}/send-text`, {
      method: 'POST',
      headers: HEADERS(),
      body: JSON.stringify({ phone, message: mensagem }),
    });
    const json = await r.json();
    if (!r.ok) throw new Error(JSON.stringify(json));
    logger.info(`[ZAPI] texto enviado → ${phone}`, { messageId: json.messageId });
    return json;
  } catch (e) {
    logger.error(`[ZAPI] falha ao enviar texto → ${phone}`, e.message);
    return null;
  }
}

/** Verifica se o número está conectado/ativo no WhatsApp */
export async function verificarNumero(numero) {
  const phone = normalizarFone(numero);
  try {
    const r = await fetch(`${BASE()}/phone-exists?phone=${phone}`, { headers: HEADERS() });
    const json = await r.json();
    return json?.exists === true;
  } catch {
    return false;
  }
}

/** Busca informações do contato (nome salvo no WhatsApp) */
export async function infoContato(numero) {
  const phone = normalizarFone(numero);
  try {
    const r = await fetch(`${BASE()}/contacts?phone=${phone}`, { headers: HEADERS() });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

/** Configura webhook no Z-API */
export async function configurarWebhook(webhookUrl, secret) {
  try {
    const r = await fetch(`${BASE()}/update-webhook`, {
      method: 'PUT',
      headers: HEADERS(),
      body: JSON.stringify({
        webhookUrl,
        webhookByEvents: false,
        base64: false,
      }),
    });
    const json = await r.json();
    logger.info('[ZAPI] webhook configurado', { url: webhookUrl, resp: json });
    return json;
  } catch (e) {
    logger.error('[ZAPI] falha ao configurar webhook', e.message);
    return null;
  }
}

/**
 * Envia alerta para um grupo WhatsApp.
 * groupId: ID do grupo no formato "XXXXXXXXXXXXX@g.us" (sem o @g.us no Z-API — passar só os números + @g.us)
 * No Z-API, o phone do grupo é o próprio groupId.
 */
export async function alertarGrupo(groupId, mensagem) {
  if (!groupId) return null;
  try {
    const r = await fetch(`${BASE()}/send-text`, {
      method: 'POST',
      headers: HEADERS(),
      body: JSON.stringify({ phone: groupId, message: mensagem }),
    });
    const json = await r.json();
    if (!r.ok) throw new Error(JSON.stringify(json));
    logger.info(`[ZAPI] alerta grupo enviado → ${groupId}`);
    return json;
  } catch (e) {
    logger.error(`[ZAPI] falha ao alertar grupo → ${groupId}`, e.message);
    return null;
  }
}

/**
 * Envia o contato do lead como vCard para os admins.
 * A API do Z-API não permite gravar diretamente na agenda —
 * o vCard aparece no WhatsApp do admin com botão "Salvar contato" (1 toque).
 * Também tenta /contacts/save como fallback caso o endpoint seja liberado no plano.
 */
export async function salvarContato(numero, nome) {
  if (!nome || nome === 'Desconhecido') return null;
  const phone = normalizarFone(numero);

  // Envia vCard para todos os admins (ADMIN_PHONES) e para o ADMIN_PHONE principal
  const adminPhones = new Set([
    ...(process.env.ADMIN_PHONES || '').split(',').map(n => normalizarFone(n.trim())).filter(Boolean),
    ...(process.env.ADMIN_PHONE ? [normalizarFone(process.env.ADMIN_PHONE)] : []),
  ]);

  const resultados = [];
  for (const adminPhone of adminPhones) {
    try {
      const r = await fetch(`${BASE()}/send-contact`, {
        method: 'POST',
        headers: HEADERS(),
        body: JSON.stringify({ phone: adminPhone, contactName: nome, contactPhone: phone }),
      });
      const json = await r.json().catch(() => ({}));
      if (r.ok) {
        logger.info(`[ZAPI] vCard enviado para ${adminPhone} — ${phone} (${nome})`);
        resultados.push(json);
      } else {
        logger.warn(`[ZAPI] falha ao enviar vCard para ${adminPhone}`, JSON.stringify(json));
      }
    } catch (e) {
      logger.warn(`[ZAPI] erro ao enviar vCard → ${adminPhone}`, e.message);
    }
  }
  return resultados;
}

/** Status da instância (conexão) */
export async function statusInstancia() {
  try {
    const r = await fetch(`${BASE()}/status`, { headers: HEADERS() });
    return await r.json();
  } catch (e) {
    logger.error('[ZAPI] falha ao verificar status', e.message);
    return null;
  }
}
