import { Router } from 'express';
import { logger } from '../lib/logger.js';
import { enviarTexto, normalizarFone, simularDigitando, salvarContato } from '../lib/zapi.js';
import {
  buscarLeadPorFone, criarLeadWhatsApp, registrarMensagem,
  atualizarEtapa, formatarHistorico,
} from '../lib/lead.js';
import {
  promptSDR, promptConsultor, promptCloser, promptSupervisor,
  rotearAgente, extrairCRM, limparResposta, extrairResumoEquipe,
  promptAdmin,
} from '../lib/agentes.js';
import { chamarClaude } from '../lib/ia.js';
import { detectarIdioma } from '../lib/idioma.js';
import { transcreverAudio, extrairAudioPayload } from '../lib/audio.js';

export const router = Router();

const processados = new Set();
const modoHumano = new Set();

// Fila por número — evita que mensagens do mesmo lead se sobreponham
const filaProcessando = new Set();
const filaEspera = new Map(); // fone → última mensagem pendente

// Números que recebem alerta quando lead demonstra interesse real
// Env var ALERT_PHONES: números separados por vírgula (ex: "5591...,5519...,5591...")
// Fallback hardcoded com os números da diretoria
function getAlertPhones() {
  if (process.env.ALERT_PHONES) {
    return process.env.ALERT_PHONES.split(',').map(n => n.trim()).filter(Boolean);
  }
  return ['559184967330', '559191301787', '5519988484000', '595974130666'];
}

// Etapas que disparam alerta para a diretoria
const ETAPAS_ALERTA = new Set(['interessado', 'apresentacao_enviada', 'qualificado', 'reuniao_solicitada']);
// Controle: evita alertar várias vezes o mesmo lead na mesma etapa
const alertasDisparados = new Map(); // `${fone}:${etapa}` → true

router.post('/', async (req, res) => {
  res.status(200).json({ ok: true });
  const payload = req.body;

  try {
    if (payload?.type === 'MessageStatusCallback') return;

    if (payload?.type === 'ConnectionCallback' || payload?.type === 'DisconnectedCallback') {
      if (payload?.type === 'DisconnectedCallback' && process.env.ADMIN_PHONE) {
        await enviarTexto(process.env.ADMIN_PHONE, '⚠️ WhatsApp desconectado. Acesse app.z-api.io para reconectar.');
      }
      return;
    }

    if (payload?.fromMe === true) return;
    if (!['ReceivedCallback', 'AudioCallback'].includes(payload?.type)) return;

    const msgId = payload?.messageId;
    if (msgId && processados.has(msgId)) return;
    if (msgId) processados.add(msgId);
    if (processados.size > 500) {
      const iter = processados.values();
      for (let i = 0; i < 100; i++) processados.delete(iter.next().value);
    }

    const fone = normalizarFone(payload.phone || payload.senderPhone || '');
    const nomeWpp = payload.senderName || payload.chatName || '';
    if (!fone) return;

    // Admins entram em modo interno — não são leads
    const adminPhonesRaw = process.env.ADMIN_PHONES || '559184967330,559191301787,5519988484000,595974130666,5571996578028';
    const adminPhones = adminPhonesRaw.split(',').map(n => normalizarFone(n.trim())).filter(Boolean);
    if (adminPhones.includes(fone)) {
      const msgAdmin = payload.text?.message || payload.caption || '';
      if (!msgAdmin) return;
      const leonardoPhone = normalizarFone(process.env.LEONARDO_PHONE || '559191301787');
      // Leonardo: verifica primeiro se tem dúvida pendente para repassar ao lead
      if (fone === leonardoPhone && duvidasPendentes.size > 0) {
        await processarRespostaLeonardo(fone, msgAdmin);
        return;
      }
      // Qualquer admin: modo conversa interna com o agente
      setImmediate(() => processarMensagemAdmin(fone, nomeWpp, msgAdmin).catch(() => {}));
      return;
    }

    let texto = payload.text?.message || payload.caption || '';
    let isAudio = false;

    if (payload.type === 'AudioCallback' || (!texto && payload?.audio)) {
      const audioData = extrairAudioPayload(payload);
      if (audioData) {
        const transcricao = await transcreverAudio(audioData.url, audioData.base64);
        if (transcricao) { texto = transcricao; isAudio = true; }
        else {
          await enviarTexto(fone, 'Recebi seu áudio! Poderia escrever por texto?');
          return;
        }
      }
    }

    if (!texto) return;

    const optOut = /\b(parar|stop|cancelar|unsubscribe|não quero|nao quero|desinscrever)\b/i.test(texto);
    if (optOut) {
      modoHumano.add(fone);
      const lead = await buscarLeadPorFone(fone);
      if (lead) await atualizarEtapa(lead.id, 'perdido', { opt_out: true });
      await enviarTexto(fone, 'Entendido, não mandaremos mais mensagens.');
      return;
    }

    const querHumano = /\b(humano|pessoa|atendente|equipe|falar com algu[eé]m|gerente|responsável)\b/i.test(texto);
    if (querHumano) {
      modoHumano.add(fone);
      const lead = await buscarLeadPorFone(fone);
      if (lead) await atualizarEtapa(lead.id, 'reuniao_solicitada', { agente_atual: 'humano' });
      await enviarTexto(fone, 'Claro, já aviso a equipe. Em breve alguém fala contigo pelo +55 71 99657-8028');
      if (process.env.ADMIN_PHONE) {
        await enviarTexto(process.env.ADMIN_PHONE, `🚨 Atendimento humano solicitado\n\nLead: ${nomeWpp || fone}\nFone: ${fone}\nMensagem: "${texto}"`);
      }
      return;
    }

    if (modoHumano.has(fone)) return;

    // Fila por número: se já está processando esse lead, guarda a última mensagem e sai
    if (filaProcessando.has(fone)) {
      filaEspera.set(fone, { texto, nomeWpp, isAudio, payload });
      logger.debug('[WEBHOOK] mensagem enfileirada', { fone });
      return;
    }

    filaProcessando.add(fone);
    try {
      await processarMensagem(fone, nomeWpp, texto, isAudio);
    } finally {
      filaProcessando.delete(fone);
      // Se chegou nova mensagem enquanto processava, processa agora
      const pendente = filaEspera.get(fone);
      if (pendente) {
        filaEspera.delete(fone);
        setImmediate(() => {
          filaProcessando.add(fone);
          processarMensagem(fone, pendente.nomeWpp, pendente.texto, pendente.isAudio)
            .catch(e => logger.error('[WEBHOOK] erro na fila pendente', e.message))
            .finally(() => filaProcessando.delete(fone));
        });
      }
    }

  } catch (e) {
    logger.error('[WEBHOOK] erro não tratado', e.message);
  }
});

async function processarMensagem(fone, nomeWpp, texto, isAudio) {
  // Busca lead — isNovoLead é TRUE apenas na primeira mensagem de sempre
  let lead = await buscarLeadPorFone(fone);
  const isNovoLead = !lead;

  const idioma = lead?.idioma ? lead.idioma : await detectarIdioma(texto);

  if (!lead) {
    lead = await criarLeadWhatsApp({ fone, nome: nomeWpp, mensagem: texto, idioma, afiliadoCodigo: null });
    // Salva o nome do contato na agenda do WhatsApp para identificação futura
    if (lead && nomeWpp) salvarContato(fone, nomeWpp).catch(() => {});
  } else {
    const extras = {};
    if (!lead.idioma && idioma) extras.idioma = idioma;
    if (nomeWpp && (!lead.nome || lead.nome === 'Desconhecido')) { extras.nome = nomeWpp; lead.nome = nomeWpp; }
    if (isAudio) extras.audio_transcrito = true;
    await registrarMensagem(lead.id, 'recebida', texto, Object.keys(extras).length ? extras : undefined);
  }

  if (!lead) {
    logger.error('[WEBHOOK] lead não encontrado', { fone });
    await enviarTexto(fone, 'Olá! Recebemos sua mensagem. Um momento, já te atendo. 🌱');
    return;
  }

  if (idioma && !lead.idioma) lead.idioma = idioma;
  lead._isNovo = isNovoLead;

  // Se o lead já foi atendido por humano (campo persistido no CRM), a IA não entra
  if (lead.agente_atual === 'humano') {
    logger.info('[WEBHOOK] lead em atendimento humano — IA pausada', { fone });
    if (process.env.ADMIN_PHONE) {
      const nomeExibir = lead.nome && lead.nome !== 'Desconhecido' ? lead.nome : fone;
      enviarTexto(process.env.ADMIN_PHONE,
        `💬 Mensagem de lead em atendimento humano\n\nLead: ${nomeExibir}\nFone: wa.me/${fone}\n\n"${texto.slice(0, 200)}"`
      ).catch(() => {});
    }
    return;
  }

  const historico = formatarHistorico(lead.historico);
  const agente = rotearAgente(lead);
  logger.info('[WEBHOOK] roteando', { fone, agente, isNovoLead, idioma });

  let systemPrompt;
  if (agente === 'closer')         systemPrompt = promptCloser(lead, historico, texto);
  else if (agente === 'consultor') systemPrompt = promptConsultor(lead, historico, texto);
  else                             systemPrompt = promptSDR(lead, historico, texto);

  const respostaRaw = await chamarClaude(systemPrompt, texto);
  if (!respostaRaw) {
    await enviarTexto(fone, 'Desculpe, problema técnico. Nossa equipe entra em contato em breve.');
    return;
  }

  const crm = extrairCRM(respostaRaw);
  const resumoEquipe = extrairResumoEquipe(respostaRaw);
  const resposta = limparResposta(respostaRaw);

  await simularDigitando(fone, resposta);
  await enviarTexto(fone, resposta);

  const extrasLead = { agente_atual: agente };
  if (crm?.etapa) extrasLead.etapa_funil = crm.etapa;
  if (crm?.perfil) extrasLead.perfil_interesse = crm.perfil;
  if (idioma) extrasLead.idioma = idioma;
  await registrarMensagem(lead.id, 'enviada', resposta, extrasLead);

  // Encaminha dúvida para o Leonardo quando o agente não sabe responder
  if (crm?.proximo_agente === 'consulta_leonardo' && crm?.duvida) {
    const nomeExibir = lead.nome && lead.nome !== 'Desconhecido' ? lead.nome : fone;
    const leonardoPhone = normalizarFone(process.env.LEONARDO_PHONE || '559191301787');
    const msgLeonardo = `❓ Dúvida pra você — lead perguntou isso\n\nLead: ${nomeExibir}\nFone: wa.me/${fone}\n\n"${crm.duvida}"\n\nResponde aqui quando souber. Repasso direto pro lead.`;
    enviarTexto(leonardoPhone, msgLeonardo).catch(() => {});
    registrarDuvidaParaLeonardo(fone, lead.id, crm.duvida);
    logger.info('[WEBHOOK] dúvida encaminhada para Leonardo', { fone, duvida: crm.duvida });
  }

  // Alerta diretoria quando lead demonstra interesse real
  const etapaAtual = crm?.etapa || lead.etapa_funil;
  if (etapaAtual && ETAPAS_ALERTA.has(etapaAtual)) {
    const chaveAlerta = `${fone}:${etapaAtual}`;
    if (!alertasDisparados.has(chaveAlerta)) {
      alertasDisparados.set(chaveAlerta, true);
      if (alertasDisparados.size > 1000) {
        const iter = alertasDisparados.keys();
        for (let i = 0; i < 200; i++) alertasDisparados.delete(iter.next().value);
      }
      const nomeExibir = lead.nome && lead.nome !== 'Desconhecido' ? lead.nome : fone;
      const label = etapaAtual === 'qualificado' ? '🔥 Lead quente' :
                    etapaAtual === 'reuniao_solicitada' ? '🤝 Quer falar com a equipe' :
                    etapaAtual === 'apresentacao_enviada' ? '👀 Viu a apresentação' :
                    '✅ Lead interessado';
      const msgAlerta = `${label}\n\nNome: ${nomeExibir}\nFone: wa.me/${fone}\nEtapa: ${etapaAtual.replace(/_/g, ' ')}\n\nÚltima mensagem:\n"${texto.slice(0, 200)}"`;
      const phones = getAlertPhones();
      phones.forEach(p => enviarTexto(p, msgAlerta).catch(() => {}));
    }
  }

  if (resumoEquipe && process.env.ADMIN_PHONE) {
    await enviarTexto(process.env.ADMIN_PHONE, `🌍 Lead internacional — ${idioma?.toUpperCase()}\n\n${resumoEquipe}`);
  }

  monitorarSupervisor(lead, historico + `\n[lead]: ${texto}\n[raizes]: ${resposta}`).catch(() => {});
}

const mapaNomesAdmin = {
  '559184967330':  'Khimberly',
  '559191301787':  'Leonardo',
  '5519988484000': 'Júnior',
  '595974130666':  'Júnior (RDM)',
  '5571996578028': 'Admin',
};

async function processarMensagemAdmin(fone, nomeWpp, texto) {
  const nomeAdmin = mapaNomesAdmin[fone] || nomeWpp || 'Admin';
  logger.info('[WEBHOOK] mensagem de admin', { fone, nomeAdmin, texto: texto.slice(0, 80) });

  // Comandos diretos (sem IA)
  const cmd = texto.trim().toLowerCase();

  if (cmd.startsWith('pausar ')) {
    const alvo = normalizarFone(cmd.replace('pausar ', '').trim());
    modoHumano.add(alvo);
    await enviarTexto(fone, `✅ IA pausada para ${alvo}. Manda "retomar ${alvo}" quando quiser reativar.`);
    return;
  }
  if (cmd.startsWith('retomar ')) {
    const alvo = normalizarFone(cmd.replace('retomar ', '').trim());
    modoHumano.delete(alvo);
    await enviarTexto(fone, `✅ IA reativada para ${alvo}.`);
    return;
  }
  if (cmd === 'status' || cmd === 'oi' || cmd === 'olá' || cmd === 'ola') {
    const pausados = [...modoHumano];
    const msg = pausados.length
      ? `🤖 Agente online.\n\nLeads com IA pausada (${pausados.length}):\n${pausados.map(n => `• wa.me/${n}`).join('\n')}`
      : `🤖 Agente online. Nenhum lead com IA pausada.`;
    await enviarTexto(fone, msg);
    return;
  }

  // Busca contexto rápido do CRM para embasar a resposta
  let contextoLeads = 'CRM indisponível no momento.';
  try {
    const { base44 } = await import('../lib/base44.js');
    const leads = await base44.Lead.list({ limit: 20 });
    const lista = Array.isArray(leads) ? leads : (leads?.items ?? []);
    const resumo = lista.slice(0, 10).map(l =>
      `• ${l.nome} (${l.whatsapp || 'sem fone'}) — ${l.status} / ${l.etapa_funil || 'novo'} ${l.valor_interesse ? '— ' + l.valor_interesse : ''}`
    ).join('\n');
    contextoLeads = `Últimos ${Math.min(lista.length, 10)} leads:\n${resumo}`;
  } catch { /* silencioso */ }

  const sp = promptAdmin(nomeAdmin, contextoLeads, texto);
  const resposta = await chamarClaude(sp, texto);
  if (resposta) {
    await simularDigitando(fone, resposta);
    await enviarTexto(fone, resposta);
  }
}

router.post('/controle', (req, res) => {
  const { acao, fone, secret } = req.body;
  if (secret !== process.env.WEBHOOK_SECRET) return res.status(401).json({ erro: 'não autorizado' });
  const f = normalizarFone(fone);
  if (!f) return res.status(400).json({ erro: 'fone inválido' });
  if (acao === 'pausar')  { modoHumano.add(f);   return res.json({ ok: true, fone: f, modo: 'humano' }); }
  if (acao === 'retomar') { modoHumano.delete(f); return res.json({ ok: true, fone: f, modo: 'ia' }); }
  res.json({ modoHumano: [...modoHumano] });
});

async function monitorarSupervisor(lead, historico) {
  const sp = promptSupervisor(lead, historico);
  const raw = await chamarClaude(sp, 'analise');
  if (!raw) return;
  try {
    const diag = JSON.parse(raw.replace(/```json|```/g, '').trim());
    if (diag.alerta && diag.urgencia === 'alta') {
      const msgAlerta = `⚡ *Supervisor — Alerta ALTA*\n\nLead: ${lead.nome} (${lead.whatsapp})\nTipo: ${diag.tipo_alerta}\n${diag.descricao}\n\nAção: ${diag.acao_recomendada}`;
      const destinos = new Set(getAlertPhones());
      if (process.env.ADMIN_PHONE) destinos.add(process.env.ADMIN_PHONE);
      for (const dest of destinos) {
        await enviarTexto(dest, msgAlerta).catch(() => {});
      }
    }
  } catch { /* não era JSON */ }
}

// Mapa: fone_lead → { leadId, duvida } — guarda dúvidas pendentes aguardando Leonardo
const duvidasPendentes = new Map();

/**
 * Quando o agente não sabe responder, registra a dúvida e pede para o Leonardo.
 * Chamado de dentro de processarMensagem via crm.proximo_agente === 'consulta_leonardo'.
 */
export function registrarDuvidaParaLeonardo(foneLead, leadId, duvida) {
  duvidasPendentes.set(foneLead, { leadId, duvida, ts: Date.now() });
  // limpa entradas com mais de 24h
  for (const [k, v] of duvidasPendentes) {
    if (Date.now() - v.ts > 86_400_000) duvidasPendentes.delete(k);
  }
}

/**
 * Leonardo respondeu — encontra o lead certo e repassa a resposta.
 * Formato esperado de Leonardo: pode ser livre; o agente usa a resposta como contexto.
 */
async function processarRespostaLeonardo(fone, texto) {
  if (!texto) return;
  logger.info('[WEBHOOK] resposta do Leonardo recebida', { texto: texto.slice(0, 100) });

  // Encontra a dúvida mais recente pendente (última enviada)
  let alvo = null;
  let foneLead = null;
  for (const [k, v] of duvidasPendentes) {
    if (!alvo || v.ts > alvo.ts) { alvo = v; foneLead = k; }
  }

  if (!alvo) {
    // Sem dúvida pendente — Leonardo está mandando recado avulso, loga e ignora
    logger.info('[WEBHOOK] Leonardo sem dúvida pendente associada');
    return;
  }

  duvidasPendentes.delete(foneLead);

  // Repassa a resposta do Leonardo ao lead como mensagem do agente
  try {
    await registrarMensagem(alvo.leadId, 'enviada', `[Leonardo]: ${texto}`);
    await enviarTexto(foneLead, texto);
    logger.info('[WEBHOOK] resposta do Leonardo repassada ao lead', { foneLead });
  } catch (e) {
    logger.error('[WEBHOOK] erro ao repassar resposta do Leonardo', e.message);
  }
}
