# discopanel-mcp

Servidor [MCP](https://modelcontextprotocol.io) para gerir o [DiscoPanel](https://github.com/discohaus/discopanel) a partir do Claude ou de outro cliente MCP: servidores de Minecraft, consola, ficheiros, mods, módulos, tarefas e backups.

Projeto não oficial, sem ligação aos autores do DiscoPanel.

## Configuração

Precisa de Node.js 20.12 ou mais recente.

1. Descarrega o código com `git clone https://github.com/snaffey/discopanel-mcp.git` e, dentro da pasta, corre `npm install`.
2. No DiscoPanel, abre a página **Profile** e cria um token de API (começa por `dp_`). O token tem as permissões do teu utilizador; para limitar o acesso, cria um utilizador com um role mais restrito.
3. Copia `.env.example` para `.env` e preenche `DISCOPANEL_URL` e `DISCOPANEL_TOKEN`. O `.env` está no `.gitignore`.
4. Regista o servidor no Claude Code:

```bash
claude mcp add discopanel --scope user -- node /caminho/para/discopanel-mcp/server.js
```

| Variável | Obrigatória | Descrição |
|---|---|---|
| `DISCOPANEL_URL` | sim | Endereço do painel, por exemplo `http://localhost:8080` |
| `DISCOPANEL_TOKEN` | sim | Token de API |
| `DISCOPANEL_PROXY_HEADER` | não | Cabeçalho extra exigido pelo proxy, no formato `Nome: valor` |
| `DISCOPANEL_INSECURE_TLS` | não | `1` para aceitar certificados autoassinados (só em rede local) |
| `DISCOPANEL_OPENAPI_URL` | não | De onde descarregar o esquema da API |

As variáveis definidas no cliente MCP têm prioridade sobre as do `.env`.

### DiscoPanel atrás de uma página de login

Se o painel estiver atrás de outro login (Cosmos, Authelia…), o proxy bloqueia a API e as ferramentas respondem com um aviso. Há duas soluções:

**Rota só para a API (Cosmos).** Cria uma segunda rota com o mesmo domínio e destino, o prefixo `/discopanel.v1.`, sem login, e um filtro adicional do tipo `header` com um valor longo e aleatório. Põe o mesmo cabeçalho em `DISCOPANEL_PROXY_HEADER`. No Cosmos, a rota da API tem de ficar abaixo da rota do painel na lista, porque as últimas têm prioridade. Os pedidos sem o cabeçalho continuam a ir para a rota com login.

**Túnel SSH.** Com o painel aberto só em `127.0.0.1` no servidor:

```bash
ssh -N -L 8080:127.0.0.1:8080 utilizador@servidor
```

## Ferramentas

| Ferramenta | O que faz |
|---|---|
| `discopanel_status` | Versão, utilizador e estado dos servidores |
| `discopanel_list_servers` / `get_server` | Lista e detalhes dos servidores |
| `discopanel_get_logs` / `health_report` | Consola e diagnóstico |
| `discopanel_manage_server` | `start`, `stop`, `restart`, `recreate` |
| `discopanel_send_command` | Executa um comando na consola |
| `discopanel_create_server` / `update_server` / `delete_server` | Cria, altera e apaga servidores |
| `discopanel_get_properties` / `update_properties` | Definições do servidor (as passwords vêm ocultas) |
| `discopanel_get_routing` | Como os jogadores chegam ao servidor |
| `discopanel_list_files` / `read_file` / `write_file` | Ficheiros do servidor |
| `discopanel_list_mods` / `search_modpacks` | Mods instalados e pesquisa de modpacks |
| `discopanel_list_modules` / `get_module_logs` / `manage_module` | Módulos (Doctor, Geyser, BlueMap…) |
| `discopanel_list_tasks` / `run_task` | Tarefas agendadas |
| `discopanel_list_backups` / `restore_backup` | Backups |
| `discopanel_find_endpoints` / `api_request` | Procura e chama qualquer outro método da API |

As ferramentas que alteram ou apagam algo levam o `destructiveHint` do MCP, para o cliente poder pedir confirmação. Apagar um servidor elimina também o mundo e exige repetir o nome exato.

## Testes

`npm test` corre o servidor contra um DiscoPanel simulado, que recusa pedidos fora do esquema oficial da API. Precisa de internet para descarregar o esquema.

## Licença

[MIT](LICENSE)
