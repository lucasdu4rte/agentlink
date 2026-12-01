import { RelayError } from './relay-client'

export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message)
    this.name = 'CliError'
  }
}

export class UsageError extends CliError {
  constructor(message: string) {
    super(message, 2)
    this.name = 'UsageError'
  }
}

const RELAY_MESSAGES: Record<string, string> = {
  unreachable: 'Não foi possível alcançar o relay. Verifique a conexão e a URL do relay.',
  'clock-skew': 'O relay recusou a requisição: relógio do sistema fora de sincronia. Ajuste a hora do computador e tente de novo.',
  'bad-signature': 'O relay não reconheceu este dispositivo. Confira o apelido e as chaves deste computador.',
  'invalid-invite': 'Segredo de convite inválido.',
  'handle-taken': 'Esse apelido já está em uso no relay.',
  'wrong-code': 'Código de pareamento incorreto.',
  'code-expired': 'O código de pareamento expirou ou esgotou as tentativas. Peça um novo com `agentlink pair create`.',
  'unknown-mailbox': 'Apelido desconhecido no relay.',
  'not-paired': 'Vocês ainda não estão pareados.',
  forbidden: 'O relay recusou a operação para este dispositivo.',
  'mailbox-full': 'A caixa de entrada do destinatário está cheia.',
  'too-large': 'A mensagem é grande demais para o relay.',
  'id-conflict': 'O relay já tem uma mensagem diferente com este id.',
  'upgrade-required': 'O relay exigiu uma conexão WebSocket.',
  'invalid-request': 'O relay recusou a requisição.',
  'invalid-body': 'O relay recusou o conteúdo da requisição.',
  internal: 'O relay falhou internamente. Tente de novo em instantes.',
}

export function describeRelayError(error: RelayError): string {
  return RELAY_MESSAGES[error.code] ?? `O relay respondeu com um erro inesperado (${error.status} ${error.code}).`
}
