'use client';

import { Copyable } from './ui';

/**
 * In-app guide for merchants, shown on the connect screen and in the account tab.
 * Facts come from the Pix2DePix documentation (https://www.pix2depix.com/docs) and from how this system uses it;
 * keep it in step with docs/DOCUMENTACAO.md, sections 11.4 to 11.8.
 */
/** This wallet's fixed address, to register as the default DePix address of the Pix2DePix account. */
export function DefaultAddress({ address }: { address: string }) {
  return (
    <div>
      <p><strong>Endereço desta carteira para receber as cobranças</strong></p>
      <Copyable value={address} />
      <p className="soft">Cadastre-o como <strong>endereço DePix padrão</strong> da sua conta no painel do Pix2DePix, em cada ambiente que usar.
        É para ele que o Pix2DePix envia o DePix das cobranças sem split, e ele é exigido para usar a taxa própria do comerciante (merchantFeeBps).
        Se outro endereço estiver cadastrado, o DePix liberado vai para lá e não aparece aqui. Este endereço é sempre o mesmo e volta ao restaurar as 12 palavras.</p>
    </div>
  );
}

export function MerchantGuide({ webhookUrl, address }: { webhookUrl?: string; address: string }) {
  return (
    <div className="guide">
      <h2>Guia da área do comerciante</h2>

      <details>
        <summary>O que é e como o dinheiro chega</summary>
        <p>Você cobra seus clientes por Pix e recebe <strong>DePix</strong> (1 DePix = R$ 1,00) na rede Liquid, usando a <strong>sua própria conta</strong> no Pix2DePix.
          O dinheiro nunca passa por esta carteira: o Pix2DePix converte o Pix e entrega o DePix no endereço padrão da sua conta lá, ou nos endereços do split.</p>
        <ol>
          <li>Você cria a cobrança aqui e mostra o QR ou o copia e cola ao cliente.</li>
          <li>O cliente paga pelo app do banco. A cobrança fica <strong>Pago, aguardando liberação</strong>.</li>
          <li>Depois da retenção antifraude (normalmente 24 horas), fica <strong>Liberado</strong> e o DePix chega à sua carteira.</li>
        </ol>
        <p><strong>Só entregue o produto quando a cobrança estiver Liberada.</strong> Um Pix pago ainda pode ser devolvido durante a retenção.</p>
      </details>

      <DefaultAddress address={address} />

      <details>
        <summary>Passo a passo: começar pelo sandbox (teste, sem dinheiro)</summary>
        <ol>
          <li>Crie sua conta em <a href="https://pix2depix.com" target="_blank" rel="noreferrer">pix2depix.com</a> e ative a conta de comerciante no painel.</li>
          <li>No painel do Pix2DePix, abra <strong>API</strong> e a aba <strong>Teste</strong>. Gere uma chave: ela começa com <code>p2d_test_</code>.</li>
          <li>No painel deles, cadastre como <strong>endereço DePix padrão</strong> o endereço desta carteira, que aparece abaixo e em Conta e configurações.</li>
          <li>Copie também o <strong>segredo do webhook</strong> de teste (começa com <code>whsec_</code>). Ele aparece uma única vez.</li>
          <li>Aqui, escolha o ambiente <strong>Sandbox</strong>, cole a chave e o segredo e toque em Conectar. Conferimos a chave direto no Pix2DePix antes de guardar.</li>
          <li>Em <strong>Conta e configurações</strong>, copie a URL do webhook e cadastre na aba Teste do painel do Pix2DePix. Use <strong>Testar webhook</strong> para conferir.</li>
          <li>Crie uma cobrança de teste e use os botões <strong>Simular pagamento</strong>, <strong>Simular liberação</strong>, <strong>Simular expiração</strong> e <strong>Simular devolução</strong>. No sandbox o QR não tem valor e nada é cobrado.</li>
        </ol>
      </details>

      <details>
        <summary>Passo a passo: passar para produção</summary>
        <ol>
          <li>Termine os testes no sandbox sem falhas.</li>
          <li>No painel do Pix2DePix, em <strong>API</strong>, aba <strong>Produção</strong>, gere a chave <code>p2d_live_</code> e copie o segredo de produção. Ele é <strong>diferente</strong> do de teste.</li>
          <li>No painel deles, cadastre como <strong>endereço DePix padrão</strong> da conta de produção o endereço desta carteira abaixo. É para lá que o dinheiro das cobranças vai.</li>
          <li>Aqui, em Conta e configurações, conecte o ambiente <strong>Produção</strong> e cadastre a URL do webhook na aba Produção do painel deles.</li>
          <li>Escolha Produção como ambiente ativo. Comece com uma cobrança de R$ 10,00 e acompanhe até Liberado.</li>
        </ol>
        <p>Os dois ambientes ficam separados: cobranças de teste não aparecem em produção, e vice-versa.</p>
      </details>

      <details>
        <summary>Webhook: atualizações automáticas</summary>
        <p>O webhook é o aviso que o Pix2DePix manda quando uma cobrança ou saque muda. Sem ele tudo funciona, mas as atualizações chegam pela verificação periódica, a cada minuto.</p>
        {webhookUrl
          ? <p>Sua URL (a mesma para teste e produção): <code>{webhookUrl}</code></p>
          : <p>A URL do seu webhook aparece em <strong>Conta e configurações</strong> depois de conectar. É a mesma para teste e produção.</p>}
        <ul>
          <li>Cadastre a URL nas abas Teste e Produção do painel do Pix2DePix e informe aqui o segredo de cada ambiente.</li>
          <li>Conferimos a assinatura de cada aviso e recusamos avisos com mais de 5 minutos de diferença no relógio.</li>
          <li>Avisos repetidos são aproveitados uma vez só. A situação é sempre confirmada consultando o Pix2DePix, nunca só pelo aviso.</li>
        </ul>
      </details>

      <details>
        <summary>Situações de uma cobrança</summary>
        <table>
          <tbody>
            <tr><td>Aguardando pagamento</td><td>QR válido, esperando o Pix.</td></tr>
            <tr><td>Pago, aguardando liberação</td><td>Pix recebido. Ainda não entregue o produto.</td></tr>
            <tr><td>Liberado</td><td>DePix enviado. Pode entregar.</td></tr>
            <tr><td>Expirada</td><td>O prazo do QR acabou sem pagamento. Crie outra.</td></tr>
            <tr><td>Cancelada</td><td>Você cancelou. Atenção: o QR continua pagável no banco; se o cliente pagar, a cobrança volta a andar.</td></tr>
            <tr><td>Devolvida</td><td>O Pix foi devolvido ao pagador e o DePix não foi enviado.</td></tr>
            <tr><td>Falhou</td><td>Não foi criada ou morreu no provedor.</td></tr>
          </tbody>
        </table>
        <p>Se aparecer <strong>Divergência com o Pix2DePix</strong>, o valor ou o identificador devolvido não bate com o que foi criado aqui. Não entregue o produto e fale com o suporte deles.</p>
      </details>

      <details>
        <summary>Taxas e limites</summary>
        <ul>
          <li><strong>Cobrança:</strong> de R$ 10,00 a R$ 5.000,00. Taxa do seu plano (por exemplo 1,99%) mais uma parte fixa (por exemplo R$ 0,99). Os valores exatos da sua conta aparecem em Conta e configurações.</li>
          <li><strong>Split:</strong> mais 1 ponto percentual sobre a taxa do plano.</li>
          <li><strong>Saque:</strong> de R$ 10,00 a R$ 6.000,00 no Pix. R$ 3,00 fixos abaixo de R$ 100,00 e um percentual acima. A cotação mostra os números antes de confirmar.</li>
          <li>Você pode definir aqui um valor máximo por cobrança e um total por dia, além dos limites do Pix2DePix.</li>
        </ul>
      </details>

      <details>
        <summary>Split: dividir o recebimento</summary>
        <ul>
          <li>Divide o valor líquido entre <strong>2 e 10 endereços Liquid</strong> (<code>lq1…</code> ou <code>ex1…</code>), sem repetir endereço.</li>
          <li>Os percentuais aceitam até duas casas decimais e precisam somar exatamente 100%.</li>
          <li>A divisão é imutável: para mudar, cancele a cobrança (se não foi paga) e crie outra.</li>
          <li>Acontece depois da liberação, em uma transação só na Liquid. O centavo que sobra vai para quem teve a maior fração cortada.</li>
          <li>Você pode salvar um split padrão em Conta e configurações e usá-lo com um toque.</li>
        </ul>
      </details>

      <details>
        <summary>Saques: de DePix para Pix</summary>
        <ol>
          <li>Informe quanto quer receber no Pix <strong>ou</strong> quanto DePix quer enviar (um dos dois), a chave Pix e o CPF/CNPJ do dono da chave. Se a chave for CPF ou CNPJ, precisa ser do mesmo documento.</li>
          <li>Confira a cotação e confirme. O Pix2DePix devolve um endereço só deste saque e o valor exato.</li>
          <li>Em produção, toque em Revisar e depois em Assinar e enviar: a carteira envia exatamente esse valor, e a taxa da rede Liquid é paga por nós.</li>
          <li>Quando o DePix chega, o saque vai para <strong>Pix a caminho</strong> e depois <strong>Pago</strong>, com o comprovante EndToEndId.</li>
        </ol>
        <p>Enviar a menos deixa o saque parado; enviar a mais não aumenta o Pix. Se o saque falhar, o DePix fica guardado no Pix2DePix: fale com o suporte deles.</p>
      </details>

      <details>
        <summary>Segurança e privacidade</summary>
        <ul>
          <li>A chave de API e o segredo do webhook ficam cifrados no servidor e nunca voltam para a tela. Você pode trocar ou remover a qualquer momento; o histórico continua.</li>
          <li>Gere uma chave só para esta integração. Se desconfiar de vazamento, revogue no painel do Pix2DePix e conecte uma nova aqui.</li>
          <li>O CPF/CNPJ do pagador vai direto para o Pix2DePix e não é guardado aqui: guardamos só a versão mascarada que eles devolvem.</li>
          <li>Repetir um pedido (clique duplo, internet caindo) nunca cria uma segunda cobrança ou saque.</li>
        </ul>
      </details>

      <details>
        <summary>Problemas comuns</summary>
        <table>
          <tbody>
            <tr><td>"A chave do Pix2DePix foi recusada"</td><td>Chave errada, revogada ou de outro ambiente. Gere outra no painel e conecte de novo.</td></tr>
            <tr><td>"A chave é de outro ambiente"</td><td>Chave <code>p2d_test_</code> vai no Sandbox; <code>p2d_live_</code> vai em Produção.</td></tr>
            <tr><td>Cobrança parada em Criando</td><td>A resposta do Pix2DePix se perdeu. Tente de novo: nada será duplicado. Em até 5 minutos se resolve sozinha.</td></tr>
            <tr><td>Situação não atualiza</td><td>Confira a URL e o segredo do webhook no ambiente certo e use Testar webhook. Sem webhook, atualiza a cada minuto.</td></tr>
            <tr><td>"Pix2DePix indisponível"</td><td>Fora do ar ou muitas chamadas. Tente em instantes, com os mesmos dados.</td></tr>
            <tr><td>"Muitas operações com este CPF/CNPJ"</td><td>O Pix2DePix limita quantos QR o mesmo pagador gera em pouco tempo. Aguarde.</td></tr>
          </tbody>
        </table>
        <p>Documentação oficial: <a href="https://www.pix2depix.com/docs" target="_blank" rel="noreferrer">pix2depix.com/docs</a>.</p>
      </details>
    </div>
  );
}
