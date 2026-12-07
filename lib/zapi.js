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

/**
 * Ativa "digitando..." no WhatsApp do lead.
 * Deve ser chamado ANTES de processar a IA — o lead vê o indicador
 * enquanto o agente "pensa".
 * @param {string} numero
 * @param {number} segundos — quanto tempo o indicador fica visível
 */
export async function ativarDigitando(numero, segundos = 20) {
  const phone = normalizarFone(numero);
  try {
    await fetch(`${BASE()}/send-typing`, {
      method: 'POST',
      headers: HEADERS(),
      body: JSON.stringify({ phone, time: segundos }),
    });
  } catch { /* silencioso */ }
}

/** Simula "digitando..." proporcional ao tamanho da resposta, depois envia */
export async function simularDigitando(numero, mensagem) {
  const phone = normalizarFone(numero);
  // Velocidade humana: ~5 chars/seg, mínimo 3s, máximo 12s
  const chars = mensagem.length;
  const vel = 4 + Math.random() * 2;
  const segundos = Math.min(Math.max(Math.ceil(chars / vel), 3), 12);
  try {
    await fetch(`${BASE()}/send-typing`, {
      method: 'POST',
      headers: HEADERS(),
      body: JSON.stringify({ phone, time: segundos }),
    });
  } catch { /* silencioso */ }
  await new Promise(r => setTimeout(r, segundos * 1000));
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
 * Registra o contato do lead na lista interna para exportação VCF.
 * A API do Z-API não suporta gravação direta na agenda via API.
 * Os contatos ficam disponíveis em GET /contacts/export.vcf — abre no celular e importa tudo.
 */
export async function salvarContato(numero, nome) {
  if (!nome || nome === 'Desconhecido') return null;
  const phone = normalizarFone(numero);
  contatosLeads.set(phone, { nome, phone, ts: Date.now() });
  logger.info(`[ZAPI] contato registrado para exportação → ${phone} (${nome})`);
  return { phone, nome };
}

// Mapa em memória: phone → { nome, phone, ts }
// Persiste enquanto o servidor estiver rodando; Railway reinicia preservam via /contacts/export.vcf
export const contatosLeads = new Map();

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
