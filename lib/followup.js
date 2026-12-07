/**
 * Sistema de Follow-up Inteligente — Raízes do Etanol
 * Parte 5: acompanhamento contextual, multilíngue, respeitando opt-out
 */
import { logger } from './logger.js';
import { buscarLeadPorFone, registrarMensagem, formatarHistorico } from './lead.js';
import { base44 } from './base44.js';
import { chamarClaude } from './ia.js';
import { instrucaoIdioma } from './idioma.js';
import { enviarTexto } from './zapi.js';

// Intervalo mínimo entre follow-ups (em horas)
const INTERVALO_MINIMO_H = 24;
// Número máximo de tentativas antes de desistir
const MAX_TENTATIVAS = 3;

// Cache de números que já receberam follow-up hoje (em memória — reiniciado com o servidor)
const tentativasHoje = new Map(); // fone → count

/**
 * Verifica se um lead merece follow-up e gera a mensagem.
 * Retorna { mensagem, enviar: true/false } ou null.
 */
export async function gerarFollowup(lead) {
  const etapa = lead.etapa_funil || 'novo';
  const idioma = lead.idioma || 'pt';

  // Não fazer follow-up nessas etapas
  const etapasParar = ['convertido', 'perdido', 'reuniao_agendada'];
  if (etapasParar.includes(etapa)) return null;

  // Verifica opt-out no histórico
  if (lead.historico?.includes('"opt_out":true')) return null;

  // Verifica tentativas
  const fone = lead.whatsapp;
  const tentativas = tentativasHoje.get(fone) || 0;
  if (tentativas >= MAX_TENTATIVAS) {
    logger.info('[FOLLOWUP] máximo de tentativas atingido', { fone });
    return null;
  }

  // Verifica última interação
  const ultimaInteracao = lead.ultima_interacao ? new Date(lead.ultima_interacao) : null;
  if (ultimaInteracao) {
    const horasSemContato = (Date.now() - ultimaInteracao.getTime()) / 3600000;
    if (horasSemContato < INTERVALO_MINIMO_H) {
      logger.debug('[FOLLOWUP] muito cedo para follow-up', { fone, horasSemContato: Math.round(horasSemContato) });
      return null;
    }
  }

  const historico = formatarHistorico(lead.historico);

  const instrucaoLing = instrucaoIdioma(idioma);

  // Mapeia etapa para contexto do follow-up
  const contextos = {
    novo:               'O lead entrou em contato mas ainda não recebeu atendimento.',
    primeiro_contato:   'O lead recebeu o primeiro contato mas não respondeu.',
    qualificando:       'O lead estava sendo qualificado mas a conversa parou.',
    interessado:        'O lead demonstrou interesse no projeto mas a conversa pausou.',
    apresentacao_enviada: 'O lead recebeu a apresentação do projeto mas não deu retorno.',
    qualificado:        'O lead está qualificado. Uma oportunidade real aguarda acompanhamento.',
    reuniao_solicitada: 'O lead solicitou reunião mas ainda não foi agendada.',
    follow_up:          'Este lead está marcado para acompanhamento.',
  };

  const contexto = contextos[etapa] || 'O lead precisa de acompanhamento.';

  // Copys fixas por etapa — foco em convidar para conhecer a oferta privada
  const nome = (lead.nome && lead.nome !== 'Desconhecido') ? lead.nome.split(' ')[0] : null;
  const cumprimento = nome ? `Olá, ${nome}!` : 'Olá!';

  const copysFixas = {
    novo: [
      `${cumprimento} Você entrou em contato com a gente e quero garantir que você recebeu as informações sobre a Raízes do Etanol 🌱\n\nTemos uma oferta privada de participação em uma usina de etanol no Pará e gostaria de te apresentar pessoalmente. Conseguimos conversar essa semana?`,
      `${cumprimento} Vi que você chegou até nós pela Raízes do Etanol — ótimo timing!\n\nEstamos com uma rodada de participação aberta por convite e queria te explicar como funciona. São só 15 minutinhos. Qual seria o melhor horário pra você?`,
      `${cumprimento} Passando pra garantir que você não ficou sem retorno aqui.\n\nA Raízes do Etanol é uma oferta privada — não é aberta ao público em geral. Você chegou por indicação e quero te apresentar o projeto direito. Posso te ligar ou marcar uma conversa rápida?`,
    ],
    primeiro_contato: [
      `${cumprimento} Lembrei de você aqui! Você tinha chegado até a Raízes do Etanol mas não conseguimos conversar direito.\n\nGostaria de te apresentar o projeto em detalhes — é uma oferta privada por convite, bem diferente do que se vê por aí. Tem interesse em conhecer?`,
      `${cumprimento} Passando pra retomar nosso contato sobre a Raízes do Etanol 🌱\n\nEstamos selecionando parceiros para uma nova rodada e seu perfil foi indicado. Conseguimos bater um papo essa semana?`,
      `${cumprimento} Oi! A Raízes do Etanol tem uma abertura de vagas essa semana e queria te apresentar antes de fecharmos.\n\nSão poucos minutos — posso te explicar como funciona a participação e tirar todas as dúvidas. Topas?`,
    ],
    qualificando: [
      `${cumprimento} A gente estava conversando sobre a Raízes do Etanol e queria dar um próximo passo!\n\nQue tal uma conversa rápida de 15 minutos pra eu te apresentar o projeto completo? Assim você tem tudo na mão pra decidir com calma.`,
      `${cumprimento} Sumido(a)! 😄 Passei pra saber se ficou alguma dúvida sobre a Raízes do Etanol.\n\nSe quiser, a gente pode marcar uma apresentação rápida do projeto — aí você vê tudo com detalhe e decide se faz sentido pra você.`,
      `${cumprimento} Retomando nossa conversa sobre a Raízes do Etanol — você estava querendo entender melhor como funciona.\n\nTenho disponibilidade essa semana pra te apresentar o projeto completo. Qual horário funciona melhor pra você?`,
    ],
    interessado: [
      `${cumprimento} Você tinha interesse na Raízes do Etanol e não queria que você ficasse sem as informações completas.\n\nQue tal a gente marcar uma apresentação rápida do projeto? Assim você vê tudo em detalhes e tira qualquer dúvida que tiver. Conseguimos essa semana?`,
      `${cumprimento} Oi! Passando pra saber se você conseguiu refletir sobre a participação na Raízes do Etanol 🌱\n\nEstou disponível pra uma conversa rápida quando você quiser. Qual seria o melhor momento?`,
      `${cumprimento} Lembrei de você! Você estava com interesse no projeto e queria ver se faz sentido marcarmos uma apresentação.\n\nSão 15–20 minutos — apresento o projeto completo, tiro todas as dúvidas e aí você decide com tranquilidade.`,
    ],
    apresentacao_enviada: [
      `${cumprimento} Enviei as informações sobre a Raízes do Etanol — conseguiu dar uma olhada?\n\nQueria saber sua impressão e, se fizer sentido, marcar uma conversa rápida pra aprofundar. Às vezes surgem dúvidas que ficam mais fáceis de resolver numa ligação. Topas?`,
      `${cumprimento} Passando pra saber o que achou das informações que te enviei sobre a Raízes do Etanol.\n\nSe quiser, posso te apresentar o projeto ao vivo — fica muito mais claro. Tem disponibilidade essa semana?`,
      `${cumprimento} Oi! Queria sua impressão sobre o que te enviei da Raízes do Etanol 😊\n\nSe ficou alguma dúvida ou quiser ver os detalhes com mais calma, me fala e a gente marca uma conversa rápida.`,
    ],
    qualificado: [
      `${cumprimento} Você estava bem encaminhado(a) no entendimento da Raízes do Etanol e queria dar continuidade.\n\nQue tal marcarmos uma conversa final pra fechar os detalhes? Qual horário funciona melhor pra você essa semana?`,
      `${cumprimento} Oi! Passei pra saber se você tem alguma dúvida final sobre a participação na Raízes do Etanol.\n\nQuando você quiser, posso te apresentar os últimos detalhes e a gente resolve tudo numa conversa rápida 😊`,
      `${cumprimento} Retomando nossa conversa — você estava com tudo muito claro sobre a Raízes do Etanol.\n\nTem disponibilidade essa semana pra a gente conversar e alinhar os próximos passos?`,
    ],
    reuniao_solicitada: [
      `${cumprimento} Você tinha pedido uma conversa sobre a Raízes do Etanol — qual seria o melhor horário pra você? 😊\n\nTenho disponibilidade hoje ou amanhã. Me fala o que funciona!`,
      `${cumprimento} Oi! Queria confirmar nossa conversa sobre a Raízes do Etanol.\n\nConseguimos marcar ainda essa semana? Me fala quando você está disponível que a gente encaixa.`,
      `${cumprimento} Passando pra agendar nossa apresentação do projeto. Pode ser ainda essa semana?\n\nSão uns 20 minutinhos — apresento tudo e você tira todas as dúvidas na hora 😊`,
    ],
    follow_up: [
      `${cumprimento} Passando pra dar um oi e saber se você ainda tem interesse em conhecer a Raízes do Etanol 🌱\n\nEstamos com vagas abertas pra essa rodada e queria te apresentar o projeto antes de fecharmos. Topas uma conversa rápida?`,
      `${cumprimento} Oi! Dando um oi por aqui. Se quiser conhecer melhor a oferta privada da Raízes do Etanol, estou disponível pra uma apresentação rápida quando você quiser.`,
      `${cumprimento} Lembrando que a Raízes do Etanol tem uma oferta aberta por convite — e você está na nossa lista de indicados.\n\nSe quiser conhecer antes de fecharmos essa rodada, me fala e a gente marca uma conversa 😊`,
    ],
  };

  // Pega o array de copys para a etapa (ou fallback)
  const copysEtapa = copysFixas[etapa] || copysFixas.novo;

  // Escolhe a copy baseada no número de tentativas já feitas (rotação)
  const tentativasAtuais = tentativasHoje.get(lead.whatsapp) || 0;
  const copyEscolhida = copysEtapa[tentativasAtuais % copysEtapa.length];

  // Se idioma não for PT, usa IA para traduzir/adaptar; PT usa copy direta
  let mensagemFinal;
  if (idioma === 'pt') {
    mensagemFinal = copyEscolhida;
  } else {
    const prompt = `Adapte esta mensagem de follow-up para o idioma ${idioma}, mantendo o tom natural e informal. Não altere o conteúdo, apenas adapte linguisticamente. Retorne APENAS a mensagem adaptada.\n\nMensagem original:\n${copyEscolhida}`;
    const adaptada = await chamarClaude(prompt, 'adaptar follow-up');
    mensagemFinal = adaptada?.trim() || copyEscolhida;
  }

  return { mensagem: mensagemFinal, idioma };
}

/**
 * Executa follow-up para todos os leads elegíveis.
 * Chamado pelo endpoint /admin/followup ou por cron externo.
 */
export async function executarFollowups(secret) {
  if (secret !== process.env.WEBHOOK_SECRET) return { erro: 'não autorizado' };

  logger.info('[FOLLOWUP] iniciando varredura de follow-ups');

  let leads = [];
  try {
    leads = await base44.Lead.list({ etapa_funil__ne: 'convertido', etapa_funil__ne2: 'perdido' });
  } catch (e) {
    logger.error('[FOLLOWUP] erro ao listar leads', e.message);
    return { erro: 'falha ao listar leads' };
  }

  const resultados = { enviados: 0, ignorados: 0, erros: 0 };

  for (const lead of leads) {
    if (!lead.whatsapp) { resultados.ignorados++; continue; }

    try {
      const fu = await gerarFollowup(lead);
      if (!fu) { resultados.ignorados++; continue; }

      await enviarTexto(lead.whatsapp, fu.mensagem);
      await registrarMensagem(lead.id, 'enviada', fu.mensagem, { tipo: 'follow_up' });

      const tentativas = (tentativasHoje.get(lead.whatsapp) || 0) + 1;
      tentativasHoje.set(lead.whatsapp, tentativas);

      resultados.enviados++;
      logger.info('[FOLLOWUP] enviado', { fone: lead.whatsapp, etapa: lead.etapa_funil });

      // Intervalo anti-ban: 20–45s aleatório entre cada envio
      const intervaloMs = 20000 + Math.floor(Math.random() * 25000);
      logger.info('[FOLLOWUP] aguardando próximo envio', { intervaloS: Math.round(intervaloMs / 1000) });
      await new Promise(r => setTimeout(r, intervaloMs));

    } catch (e) {
      logger.error('[FOLLOWUP] erro ao processar lead', { id: lead.id, erro: e.message });
      resultados.erros++;
    }
  }

  // Limpa cache de tentativas ao fim
  if (new Date().getHours() === 23) tentativasHoje.clear();

  logger.info('[FOLLOWUP] varredura concluída', resultados);
  return resultados;
}
