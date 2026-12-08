import { Router } from 'express';
import { logger } from '../lib/logger.js';
import { enviarTexto, normalizarFone, simularDigitando, ativarDigitando, salvarContato } from '../lib/zapi.js';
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

// Alertas de valor alto já disparados (evita repetir por mensagem)
const alertasValorAlto = new Set(); // fone → true

// ── Semáforo global de humanização ──────────────────────────────────────────
// Limita quantos leads são processados ao mesmo tempo e adiciona delay entre
// cada atendimento — evita o bot parecer máquina em fluxo alto de anúncios.
const SLOTS_MAXIMOS = 2; // max leads processando em paralelo
let slotsAtivos = 0;
const filaGlobal = []; // array de resolve functions aguardando slot

async function aguardarSlotHumano() {
  if (slotsAtivos < SLOTS_MAXIMOS) { slotsAtivos++; return; }
  await new Promise(resolve => filaGlobal.push(resolve));
  slotsAtivos++;
}

function liberarSlotHumano() {
  slotsAtivos = Math.max(0, slotsAtivos - 1);
  if (filaGlobal.length > 0) {
    // Delay de 6–14s antes de liberar o próximo slot — simula atendente passando pro próximo
    const delay = 6000 + Math.floor(Math.random() * 8000);
    setTimeout(() => { const next = filaGlobal.shift(); if (next) next(); }, delay);
  }
}

/**
 * Extrai o maior valor monetário mencionado no texto.
 * Retorna o valor em R$ (number) ou null.
 */
function detectarValorAlto(texto) {
  const t = texto.toLowerCase()
    .replace(/\./g, '').replace(/,/g, '.');

  // Padrões: "3 milhões", "3milhão", "R$3000000", "500 mil", "R$30.000"
  const padroes = [
    // X milhão(ões) / X milhao(es)
    { re: /(\d+(?:\.\d+)?)\s*milh[aã]o(?:es|ões)?/g, mult: 1_000_000 },
    // X mil
    { re: /(\d+(?:\.\d+)?)\s*mil\b/g, mult: 1_000 },
    // R$ XXXXXXX (sem separador ou já normalizado)
    { re: /r?\$?\s*(\d{4,}(?:\.\d+)?)/g, mult: 1 },
  ];

  let maior = 0;
  for (const { re, mult } of padroes) {
    let m;
    while ((m = re.exec(t)) !== null) {
      const val = parseFloat(m[1]) * mult;
      if (val > maior) maior = val;
    }
  }
  return maior >= 10_000 ? maior : null;
}

/**
 * Detecta objeção de desconfiança / acusação de golpe no texto.
 */
function detectarObjecaoGolpe(texto) {
  return /\b(golpe|fraude|estelionato|bandido|bandidos|enganar|engano|mentira|fake|picareta|roubando|roub[ao]|não confio|nao confio|não acredito|nao acredito|não vou cair|nao vou cair|cuidado com voc[êe]s|aplicar golpe|me enganar|me enganando|desconfio|golpista)\b/i.test(texto);
}

/**
 * Detecta intenção de ser afiliado / captador / tem rede mas não quer aportar.
 * Dois perfis:
 *   A) Quer trabalhar, não quer investir
 *   B) Tem rede de agronegócio / produtores rurais e pode indicar
 */
function detectarIntencaoEmprego(texto) {
  const t = texto.toLowerCase();

  // Perfil A: quer trabalhar / oportunidade de renda sem aportar
  const querTrabalho = /\b(emprego|trabalho|trabalhar|vaga|vagas|contratando|quero trabalhar|preciso trabalhar|quero ganhar|ganhar dinheiro|me contratar|como trabalhar|oportunidade de trabalho|ser afiliado|programa de afiliado|quero ser afiliado|indicar pessoas|como indicar|captador|captar clientes|trazer clientes)\b/.test(t);

  // Perfil B: trabalha com agro / tem rede de produtores / tem contatos
  const perfilAgro = /\b(agroneg[oó]cio|agro|produtor(es)?|fazendeiro|fazenda|rural|pecuari|lavour|grãos|soja|milho|s[uo]inicultura|agricult|cooperativa|revendedor|representante comercial|tenho (clientes|contatos|relacionamento|rede)|trabalho com (produtor|fazendeiro|agro|pessoas))\b/.test(t);

  return querTrabalho || perfilAgro;
}

/**
 * Verifica se é perfil de agronegócio — para usar resposta especializada.
 */
function isPerfilAgro(texto) {
  return /\b(agroneg[oó]cio|agro|produtor(es)?|fazendeiro|fazenda|rural|pecuari|lavour|grãos|soja|milho|agricult|cooperativa|revendedor|representante|tenho (clientes|contatos|relacionamento|rede)|trabalho com (produtor|fazendeiro|agro|pessoas))\b/i.test(texto);
}

/**
 * Detecta intenção de construir / montar usina própria.
 */
function detectarIntencaoConstrucaoUsina(texto) {
  return /\b(construir usina|montar usina|construção de usina|montagem de usina|quanto custa (uma |uma )?usina|voc[eê]s constroem|voc[eê]s montam|constroem usina|montam usina|usina pr[oó]pria|minha (pr[oó]pria )?usina|quero (montar|construir|ter) (uma |minha )?usina|pre[çc]o (da |de |pra )?usina|custo (da |de |pra )?usina)\b/i.test(texto);
}

/**
 * Resposta para quem quer trabalhar / ser afiliado.
 */
function respostaAfiliado(nome) {
  const n = nome && nome !== 'Desconhecido' ? nome.split(' ')[0] + ', ' : '';
  return `${n}entendo! Nesse caso, temos uma oportunidade que pode ser perfeita pra você — nosso Programa de Afiliados da Raízes do Etanol.

Funciona assim: você não precisa ter dinheiro para aportar. Você indica pessoas para participar do projeto, e quando elas aportam, *você ganha 5% do valor captado* — com contrato garantindo.

📌 Exemplo prático:
Você indicou alguém que aportou R$100.000 → você ganha R$5.000.

E tem mais: se você trouxer outro captador (afiliado), você ganha *1% adicional* sobre tudo que ele captar também. É um segundo nível de ganho.

Tudo formalizado com contrato de afiliado — você tem garantia por escrito.

Você tem interesse em saber mais sobre como funciona esse programa?`;
}

/**
 * Resposta especializada para quem trabalha com agronegócio / tem rede de produtores.
 */
function respostaAfiliadoAgro(nome) {
  const n = nome && nome !== 'Desconhecido' ? nome.split(' ')[0] + ', ' : '';
  return `${n}que perfil interessante! Quem trabalha com o agronegócio tem exatamente o tipo de rede que faz sentido para o nosso Programa de Afiliados da Raízes do Etanol.

A realidade é que produtores rurais, fazendeiros e pessoas do agro já entendem de operação, de safra, de risco calculado. São exatamente o perfil que mais se interessa pelo nosso projeto de etanol de milho aqui no Pará. E você já tem esse relacionamento construído.

✅ Como funciona pra você:
Você indica produtores, fazendeiros ou qualquer pessoa do seu círculo para participar da Raízes do Etanol. Quando eles aportam, *você recebe 5% do valor captado* — com contrato de afiliado.

📌 Exemplo:
Um produtor que você indicou aportou R$200.000 → você ganha R$10.000.

E se você trouxer outros captadores da sua rede, você ganha *1% adicional* sobre tudo que eles captarem também.

Tudo com contrato formal, garantia por escrito, sem burocracia.

Faz sentido pra você? Posso te explicar como funciona o credenciamento de afiliado.`;
}

/**
 * Resposta para quem quer construir / montar usina própria.
 */
function respostaConstrucaoUsina(nome) {
  const n = nome && nome !== 'Desconhecido' ? nome.split(' ')[0] + ', ' : '';
  return `${n}a Raízes do Etanol não constrói usinas para terceiros — mas posso compartilhar algo que pode ser muito valioso pra você.

O custo médio de mercado para montar uma usina é de *R$1.300.000 por cada 1.000 litros/dia de capacidade*. A Raízes do Etanol, depois de muitos anos de operação, aprendizado — e erros que nos custaram caro no começo — chegou a um custo de *R$600 por cada 1.000 litros/dia*. Uma diferença enorme.

Essa economicidade só foi possível porque erramos, ajustamos, e hoje sabemos exatamente o que funciona: quais fornecedores, quais equipamentos, como operar. Foram investimentos e prejuízos que viraram conhecimento.

💡 O que proponho:
Se você participa como parceiro da Raízes agora — com aporte a partir de R$1.000 — você passa a ter acesso a toda essa cadeia: fornecedores, operação real, comportamento da usina. Quando for montar a sua própria, você vai com tudo isso na mão e evita cometer os mesmos erros que nós cometemos.

E podemos até ser *parceiros na sua usina* no futuro, dependendo de como evoluir o relacionamento.

Você quer conhecer melhor como funciona essa participação?`;
}

/**
 * Gera resposta humanizada de quebra de objeção para acusação de golpe.
 */
function respostaQuebraObjecao(nome) {
  const cumprimento = nome && nome !== 'Desconhecido' ? `${nome.split(' ')[0]}, ` : '';
  return `${cumprimento}entendo completamente — faz todo sentido desconfiar de qualquer coisa que chega pelo WhatsApp hoje em dia. Golpes existem, e sua cautela fala bem de você.

Vou ser direto: a Raízes do Etanol é uma empresa real. Temos CNPJ ativo, escritura registrada em cartório, contrato de operação e usina física no estado do Pará. Nada disso some se você pesquisar.

Se quiser, posso te passar o CNPJ agora pra você verificar na Receita Federal. E se preferir, pode visitar a usina pessoalmente antes de qualquer decisão — sem compromisso nenhum.

Vou chamar alguém do nosso time pra falar diretamente contigo. Um momento. 🌱`;
}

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

    // Intenção de emprego / afiliado (inclui perfil agronegócio)
    if (detectarIntencaoEmprego(texto)) {
      const leadEmp = await buscarLeadPorFone(fone);
      const nomeEmp = leadEmp?.nome && leadEmp.nome !== 'Desconhecido' ? leadEmp.nome : nomeWpp;
      const ehAgro = isPerfilAgro(texto);
      const msgEmp = ehAgro ? respostaAfiliadoAgro(nomeEmp) : respostaAfiliado(nomeEmp);
      await simularDigitando(fone, msgEmp);
      await enviarTexto(fone, msgEmp);
      if (leadEmp) await registrarMensagem(leadEmp.id, 'enviada', msgEmp, { tipo: ehAgro ? 'afiliado_agro' : 'afiliado_detectado' });
      logger.info('[WEBHOOK] módulo afiliado ativado', { fone, perfil: ehAgro ? 'agro' : 'geral' });
      return;
    }

    // Intenção de construir / montar usina própria
    if (detectarIntencaoConstrucaoUsina(texto)) {
      const leadUsina = await buscarLeadPorFone(fone);
      const nomeUsina = leadUsina?.nome && leadUsina.nome !== 'Desconhecido' ? leadUsina.nome : nomeWpp;
      const msgUsina = respostaConstrucaoUsina(nomeUsina);
      await simularDigitando(fone, msgUsina);
      await enviarTexto(fone, msgUsina);
      if (leadUsina) await registrarMensagem(leadUsina.id, 'enviada', msgUsina, { tipo: 'usina_detectada' });
      logger.info('[WEBHOOK] módulo construção usina ativado', { fone });
      return;
    }

    // Objeção de golpe — responde de forma humanizada e escala imediatamente
    if (detectarObjecaoGolpe(texto)) {
      const leadGolpe = await buscarLeadPorFone(fone);
      const nomeGolpe = leadGolpe?.nome && leadGolpe.nome !== 'Desconhecido' ? leadGolpe.nome : nomeWpp;
      modoHumano.add(fone);
      if (leadGolpe) await atualizarEtapa(leadGolpe.id, 'reuniao_solicitada', { agente_atual: 'humano', objecao_golpe: true });

      const msgObjecao = respostaQuebraObjecao(nomeGolpe);
      await simularDigitando(fone, msgObjecao);
      await enviarTexto(fone, msgObjecao);

      const alerteGolpe = `🚨 *Lead acusou de golpe — ação necessária*\n\nNome: ${nomeGolpe || fone}\nFone: wa.me/${fone}\n\nMensagem:\n"${texto.slice(0, 300)}"\n\n⚠️ IA pausada. Alguém do time precisa assumir o atendimento agora.`;
      const destGolpe = new Set(getAlertPhones());
      if (process.env.ADMIN_PHONE) destGolpe.add(process.env.ADMIN_PHONE);
      for (const dest of destGolpe) await enviarTexto(dest, alerteGolpe).catch(() => {});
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
      await aguardarSlotHumano();
      try {
        await processarMensagem(fone, nomeWpp, texto, isAudio);
      } finally {
        liberarSlotHumano();
      }
    } finally {
      filaProcessando.delete(fone);
      // Se chegou nova mensagem enquanto processava, processa agora
      const pendente = filaEspera.get(fone);
      if (pendente) {
        filaEspera.delete(fone);
        setImmediate(() => {
          filaProcessando.add(fone);
          aguardarSlotHumano()
            .then(() => processarMensagem(fone, pendente.nomeWpp, pendente.texto, pendente.isAudio))
            .catch(e => logger.error('[WEBHOOK] erro na fila pendente', e.message))
            .finally(() => { liberarSlotHumano(); filaProcessando.delete(fone); });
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

  // Pausa de leitura humanizada: 4–10s antes de responder, como um humano que leu e vai digitar
  const pausaLeituraMs = 4000 + Math.floor(Math.random() * 6000);
  logger.debug('[WEBHOOK] pausa de leitura', { fone, ms: pausaLeituraMs });
  await new Promise(r => setTimeout(r, pausaLeituraMs));

  // Ativa "digitando..." enquanto a IA processa — lead vê o indicador desde o início
  await ativarDigitando(fone, 25);

  const respostaRaw = await chamarClaude(systemPrompt, texto);
  if (!respostaRaw) {
    await enviarTexto(fone, 'Desculpe, problema técnico. Nossa equipe entra em contato em breve.');
    return;
  }

  const crm = extrairCRM(respostaRaw);
  const resumoEquipe = extrairResumoEquipe(respostaRaw);
  const resposta = limparResposta(respostaRaw);

  // Se chegou mensagem mais nova enquanto processava, descarta esta resposta.
  // A fila vai processar a mais recente com histórico completo — evita resposta dupla.
  if (filaEspera.has(fone)) {
    logger.info('[WEBHOOK] mensagem mais nova na fila — resposta descartada', { fone });
    return;
  }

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

  // Alerta de valor alto — lead mencionou R$ 10k ou mais
  const valorAlto = detectarValorAlto(texto);
  if (valorAlto && !alertasValorAlto.has(fone)) {
    alertasValorAlto.add(fone);
    if (alertasValorAlto.size > 500) {
      const iter = alertasValorAlto.values();
      for (let i = 0; i < 100; i++) alertasValorAlto.delete(iter.next().value);
    }
    const nomeExibir = lead.nome && lead.nome !== 'Desconhecido' ? lead.nome : fone;
    const valorFmt = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL', maximumFractionDigits: 0 }).format(valorAlto);
    const msgValor = `💰 *Lead com valor alto — PRIORIDADE*\n\nNome: ${nomeExibir}\nFone: wa.me/${fone}\nValor mencionado: *${valorFmt}*\n\nMensagem:\n"${texto.slice(0, 300)}"\n\n👆 Esse lead merece atenção prioritária.`;
    const destValor = new Set(getAlertPhones());
    if (process.env.ADMIN_PHONE) destValor.add(process.env.ADMIN_PHONE);
    for (const dest of destValor) await enviarTexto(dest, msgValor).catch(() => {});
    logger.info('[WEBHOOK] alerta valor alto disparado', { fone, valorAlto });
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
