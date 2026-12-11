# Beancount LSP Server

A Language Server Protocol (LSP) implementation for [Beancount](https://beancount.github.io/) using by [beancount-lsp extension](https://marketplace.visualstudio.com/items?itemName=fengkx.beancount-lsp-client)

## Overview

The Beancount LSP Server provides intelligent features for Beancount files, including diagnostics, completions, hover information, and navigation capabilities etc...

```bash
npx beancount-lsp-server --stdio
```

## Usage

The LSP server can be used programmatically in your JavaScript/TypeScript application or as a standalone process.

### Neovim and Vim

Use a standalone build that includes Vim compatibility. Put `beancount-lsp-server` on your `PATH`, or replace it with the path to `dist/node/server.js` from a server build.

For Neovim 0.11 or newer, add this to `init.lua`:

```lua
vim.filetype.add({ extension = { bean = 'beancount' } })
vim.lsp.config('beancount-lsp', {
  cmd = { 'beancount-lsp-server', '--stdio' },
  filetypes = { 'beancount' },
  root_markers = { 'main.bean', '.git' },
})
vim.lsp.enable('beancount-lsp')
```

For Vim with [vim-lsp](https://github.com/prabirshrestha/vim-lsp), start Vim from the ledger directory and add this to your `vimrc`:

```vim
autocmd BufRead,BufNewFile *.bean,*.beancount setfiletype beancount
autocmd User lsp_setup call lsp#register_server({
  \ 'name': 'beancount-lsp',
  \ 'cmd': {server_info -> ['beancount-lsp-server', '--stdio']},
  \ 'allowlist': ['beancount'],
  \ 'root_uri': {server_info -> lsp#utils#path_to_uri(getcwd())},
  \ })
```

The default main ledger is `main.bean`. Set `beanLsp.mainBeanFile` in the client's settings if it has a different name. For `vim-lsp`, set `'workspace_config': {'beanLsp': {'mainBeanFile': 'ledger.bean'}}` in the server registration.

### Programmatic Usage

```typescript
import { BeancountLSPServer } from 'beancount-lsp-server';
import { createConnection, ProposedFeatures } from 'vscode-languageserver/node';

// Create a connection to the client
const connection = createConnection(ProposedFeatures.all);

// Create the Beancount LSP server
const server = new BeancountLSPServer({
	connection,
	// Additional initialization options
});

// Start the server
server.start();
```

### Initialization Parameters

When initializing the Beancount LSP server, you can provide the following parameters:

#### Required Parameters

- `connection`: The LSP connection created from `vscode-languageserver`.

#### Optional Parameters

- `extensionUri`: URI string for the extension's location. which contain `pythonFiles` directory [and python files needed](https://github.com/fengkx/beancount-lsp/tree/master/packages/lsp-client/pythonFiles)

## Server Configuration

Clients can configure the server by providing initialization options when creating the language client:

```typescript
// Connect to the server
const client = new LanguageClient(
	'beancountLanguageServer',
	'Beancount Language Server',
	{
		run: {
			module: 'beancount-lsp-server',
			transport: TransportKind.ipc,
		},
		debug: {
			module: 'beancount-lsp-server',
			transport: TransportKind.ipc,
			options: {
				execArgv: ['--nolazy', '--inspect=6009'],
			},
		},
	},
	{
		documentSelector: [{ scheme: 'file', language: 'beancount' }],
		synchronize: {
			fileEvents: workspace.createFileSystemWatcher('**/*.bean'),
		},
		initializationOptions: {
			extensionUri: extensionUri.toString(),
		},
	},
);

// Start the client
client.start();
```

## Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

## License

[MIT](LICENSE)
