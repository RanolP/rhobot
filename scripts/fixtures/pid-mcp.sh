# Tiny stdio MCP server for scripts/checks/mcp-hub.ts: its tools report which process answered. Written on the bare protocol
# (a JSON-RPC message a line) and for a shell: the hub's side is what is checked, and starting node here took most of that check.
id_of='"id":([0-9]+)' version_of='"protocolVersion":"([^"]*)"' text_of='"text":"([^"]*)"'
while IFS= read -r line; do
  [[ $line =~ $id_of ]] || continue # a notification
  id=${BASH_REMATCH[1]}
  case $line in
    *'"method":"initialize"'*)
      [[ $line =~ $version_of ]]
      body='"result":{"protocolVersion":"'${BASH_REMATCH[1]}'","capabilities":{"tools":{}},"serverInfo":{"name":"pid","version":"1.0.0"}}' ;;
    *'"method":"tools/list"'*)
      body='"result":{"tools":[{"name":"pid","description":"Process id of this server","inputSchema":{"type":"object"}},{"name":"echo","description":"Echo text","inputSchema":{"type":"object","properties":{"text":{"type":"string"}},"required":["text"]}}]}' ;;
    *'"method":"tools/call"'*)
      text=$$
      [[ $line =~ $text_of ]] && text=${BASH_REMATCH[1]}
      body='"result":{"content":[{"type":"text","text":"'$text'"}]}' ;;
    *) body='"error":{"code":-32601,"message":"no such method"}' ;;
  esac
  printf '{"jsonrpc":"2.0","id":%s,%s}\n' "$id" "$body"
done
