# rhobot spec

rhobot은 봇(OpenAI dots, grokbot, muse, openbot, tabybot 같은 종류)을 호스팅하는 AI 네이티브 플랫폼이다.

- 셀프호스트 전용이다. 외부 서비스로 만들지 않는다.

## 기반

- we shall have thin core. rich plugin.

- pi-durable(`@earendil-works/pi-durable`)을 의존성으로 쓰지 않는다. pi-durable을 얇게 자체 구현한다.

> **Draft:** pi-durable의 루프는 pi-ai로만 모델을 부른다. pi-ai는 Claude 구독 토큰 요청을 Claude Code로 위장한다(`pi-ai/dist/api/anthropic-messages.js`의 "Stealth mode"). Antigravity의 ACP 연결도 없다. 그래서 Claude와 Antigravity 스레드를 pi-durable 루프에 올릴 수 없다.

## 모델 접근

- Claude Code, Codex, Antigravity, Grok의 구독을 직접 사용한다.
- Claude Code: Claude Agent SDK가 구독을 쓴다. 토큰은 `claude setup-token`으로 발급한다. 유효기간은 1년이다. (code.claude.com 문서로 확인했다.)
  - 토큰은 rhobot의 보안 저장소 항목에 둔다. Agent SDK 자식 프로세스에는 공식 환경변수 `CLAUDE_CODE_OAUTH_TOKEN`으로 넘긴다. `~/.claude` 자격증명은 직접 읽지 않는다.
  - 요청 정체를 Claude Code로 위장하지 않는다.
- Codex: MVP 범위 밖이다. 인증 방식: _미정_
- Antigravity: MVP 범위 밖이다. ACP(Agent Client Protocol)로 연결한다. 사용자가 들은 바로는 지금은 ACP가 유일한 방법이다. 추론 API만 직접 호출하면 계정이 정지될 위험이 있다.
- Grok: MVP 범위 밖이다. 나중에 정한다.
- MVP에 들어가는 구독은 Claude Code다.

> **Draft:** 약관 확인 결과는 [subscription-policy.md](subscription-policy.md)에 있다. 본인 셀프호스트라 계정 공유 조항은 해당하지 않는다.

## 하네스

- 하네스는 전부 thin MCP로만 만든다.
- 도구 정의는 MCP에 넣는다.
- MCP에 기능을 더 많이 준다.
  - Schedule/Cron: 일반화한 도구로 준다. 형태: _미정_
  - async request user input: 형태: _미정_
  - async request user decision: 형태: _미정_
  - refine user input: 사용자가 한 말을 인터랙티브하게 refine할 수 있는 Telegram QuickJS widget UI를 준다.
    - 봇은 Mini App으로 응답한다. 사용자가 한 말은 Mini App 안에 보이고, 그 안에서 단어를 클릭한다.
    - Mini App은 Cloudflare Worker에 둔다. Durable Object가 필요하다.
    - 호스트가 Durable Object에 WebSocket으로 먼저 접속한다. Mini App의 입력과 에이전트가 만든 위젯은 이 연결로 오간다.
    - 이 릴레이(`relay/`, `src/relay/`, 배포는 `node scripts/relay-deploy.ts`)는 Mini App보다 먼저 두 가지에 쓴다.
      - MCP OAuth 콜백: `mcp_login` 도구가 redirect를 릴레이의 `/oauth/callback`으로 잡고, 코드는 WebSocket으로 기다리는 로그인에 전해진다. 어느 기기에서 승인해도 된다.
      - 시크릿 입력: `secret_request` 도구가 일회용 `/secret` 링크를 준다. 값은 브라우저에서 호스트의 일회용 공개키로 암호화되고, 호스트만 풀어 키체인에 넣는다. 에이전트에는 이름만 담긴 `secret.stored` 이벤트가 간다.
    - 접속키는 2개다.
      - host → worker 접속키 1개
      - guest → worker 접속키 1개

      - guest 접속키는 Mini App 버튼 URL의 fragment(`#` 뒤)로 전달한다.
      - host가 위젯마다 guest 접속키로 기한이 붙은 토큰을 서명해 넣는다.

> **Draft:** guest는 Mini App을 연 폰이다. 토큰 기한 값과 Telegram `initData` 서명 검증을 함께 할지는 _미정_이다.

> **Draft:** 단어를 클릭하면 에이전트가 그 자리에서 위젯을 만들어야 한다. 그래서 Mini App과 호스트의 에이전트가 실시간으로 주고받아야 하고, 호스트는 바깥에서 닿지 않으므로 Durable Object가 중계한다. 최종 값만 `sendData`로 보낸다.
    - 예: "<u>서울</u>에서"에서 "서울"을 클릭하면 generative agent UI가 지도를 만든다.
    - 예: "<u>차갑게</u>"를 클릭하면 time range로 -2도, -3도, -40% 같은 값을 선택할 수 있다.

> **Draft:** "일반화"는 한 번 실행(시각 지정), 지연 실행(N분 뒤), 반복 실행(cron 식)을 도구 하나로 다룬다는 뜻으로 읽었다. 때가 되면 이벤트가 되어 오케스트레이터로 들어간다고 가정했다. 예약 목록 보기와 취소도 같이 필요해 보인다.
>
> **Draft:** async request user input과 decision은 에이전트가 질문을 보내고 기다리지 않는다는 뜻으로 읽었다. 사용자의 답은 나중에 이벤트가 되어 같은 스레드로 돌아온다. input은 자유 텍스트 답이고, decision은 선택지 중 하나를 고르는 답이다.
>
> **Draft:** Mini App(봇 메시지의 버튼으로 여는 웹 페이지)의 주소는 HTTPS여야 한다. 에이전트가 만든 위젯 코드는 페이지 안의 QuickJS 샌드박스에서 실행한다고 읽었다. 고른 값은 `Telegram.WebApp.sendData`(최대 4096바이트)로 봇에 돌아와 이벤트가 된다. 위젯 코드를 페이지에 전달하는 방법은 _미정_이다.
- Antigravity의 시스템 프롬프트는 agy의 공식 오버라이드 기능(에이전트 정의 등)으로 하나 만들어 해당 path를 읽게 한다. 구체적인 기능은 구현할 때 고른다.

## 역할

- **호스트(host):** 오케스트레이터를 가진 러너다.
- **게스트(guest):** 오케스트레이터에 접속하는 인터페이스(예: 폰)다. rhobot을 실행하지 않는다.
- 오케스트레이터는 호스트 하나에서만 동작한다. 멀티 노드 복제는 없다.

## 오케스트레이터

- 오케스트레이터는 이벤트를 받아 스레드로 직접 포워딩한다. 채널 개념은 없다.
- 스레드가 raise한 것은 인터페이스로 간다.
  - 대화를 시작한 인터페이스가 있으면 그 인터페이스로 간다.
  - 없으면 오케스트레이터 인터페이스로 간다. 오케스트레이터가 proxy 인터페이스를 구현해서 알아서 라우팅한다.
- 인터페이스는 사람과 닿는 끝점이다(예: `TelegramDM`, `Console`). 인터페이스가 보내는 것은 이벤트가 되어 오케스트레이터로 들어간다.
- 이벤트는 확장할 수 있다. JS 플러그인을 달면 핫 리로드로 반영된다.
- 기본 이벤트의 종류와 출처:
  - GitHub/Jira 변화
  - 메일 수신
  - 메신저 멘션
  - 캘린더 변화
  - 감시(웹페이지 변화, 가격 하락, RSS 새 글)
  - 파일 변화
- jira cli shall be internalized here.
- Parallel MCP 같은 외부 MCP도 rhobot이 알아서 붙인다.
  - rhobot 설정의 `mcpServers` 목록을 모든 스레드에 붙인다.
  - implement something like magpie mcp so mcp shall get optimized.

> **Draft:** magpie의 MCP router는 여러 MCP 서버를 `magpie` 서버 하나로 묶어 에이전트에 준다. 명령으로 띄우는 서버는 한 번만 실행하고, 10분 동안 호출이 없으면 멈춘다. 도구가 10개를 넘으면 `find_tools`와 `call_tool` 두 개만 준다. Claude Agent SDK에는 이미 도구 검색(ToolSearch, MCP 도구 지연 로딩)이 있다. 그래서 Claude 스레드에는 묶기와 한 번 실행만 쓰고, `find_tools`·`call_tool`은 도구 검색이 없는 백엔드가 생길 때 붙인다.
- event pipeline을 계획한다. 예: batch로 받기 위해 debounce 처리한다.
  - pipeline은 규칙 기반이다. 판단 모델 앞에서 돈다.
  - 키별 debounce: 같은 묶음 키의 이벤트를 모아 묶음 하나로 내보낸다. 조용한 시간과 최대 대기를 둔다.
  - 스레드 inbox 묶기: 턴 중에 들어온 이벤트를 쌓아 두었다가 다음 프롬프트 하나로 합친다.
  - 저널 먼저 기록: 원본 이벤트를 저널에 먼저 쓴다. debounce 버퍼는 저널에서 다시 만든다.
  - 규칙은 JS 플러그인으로 정의한다. 규칙은 이벤트 하나를 받아 `drop`, `{ key, quietMs, maxWaitMs }`, `pass` 중 하나를 돌려준다.

> **Draft:** GitHub/Jira 변화는 PR 리뷰 댓글, CI 실패, 이슈 배정, 카드 상태 변경을 뜻한다. 각 출처는 이벤트 소스 플러그인이 된다. 메신저 멘션과 캘린더 변화는 Slack, Google 인증이 필요하다.
- 인터페이스는 확장할 수 있다. JS 플러그인을 달면 핫 리로드로 반영된다.
- 공식 인터페이스 플러그인: `TelegramDM`
- 스트리밍은 하지 않는다.
- 사용자에게 진짜로 보여 주고 싶은 메시지는 에이전트가 MCP 도구로 보낸다.
  - 먼저 작성 시작을 큐잉한다. 인터페이스는 이것을 받아 작성 중임을 보여 준다(예: TelegramDM의 입력 중 표시).
  - 그다음 보내기 도구로 메시지를 보낸다. 보내기가 작성 상태를 종료시킨다.

> **Draft:** 도구 이름은 `start_message`(작성 시작)와 `send_message(text)`(보내기)다. 에이전트의 마지막 응답 텍스트는 어디로도 보내지 않고 스레드 기록에만 남는다. 작성 시작 후 보내기 없이 턴이 끝나면 작성 상태도 끝낸다.
- TelegramDM: 설정 `telegram.enabled`·`allowedUserIds`로 켠다. 봇 토큰은 보안 저장소의 `telegram-bot-token`이고 `node scripts/set-secret.ts <name>`으로 넣거나 바꾼다. 허용된 사용자의 DM이 `telegram.message` 이벤트가 되고, 그 대화의 스레드가 raise한 답이 같은 DM으로 돌아온다.
- 내장 목적지는 두 개다. (원래 정의: 내장 채널)
  - `Unspecified`: 어디에 보낼지 모르는 이벤트를 받는다. 이 이벤트는 차후에 사람이 개입해서 처리한다.
  - `Null`: 버리는 것이 도움이 되는 이벤트를 받는다. 받은 이벤트는 버린다.
- 판단 모델은 지금 열려 있는 스레드와 새 스레드 중에서 이벤트를 보낼 곳을 고를 수 있다.
- 이벤트가 스레드와 오케스트레이터 사이를 끝없이 도는 것은 의도한 동작이다. 이것이 에이전틱 루프다.

- Antigravity 위의 `AgentThread`를 이 루프에 넣을지는 사용자가 판단하고 책임진다. rhobot은 막지 않는다. (Antigravity의 "automated loops" 금지 조항은 subscription-policy.md에 있다.)
- 라우트는 오케스트레이터가 판단한다.
- 판단 기준은 자연어 프롬프트로 튜닝한다.
- 판단 모델은 ZDR(Zero Data Retention)인 jev 같은 모델, 또는 로컬에서 돌릴 수 있는 jev 같은 모델을 선호한다.
- 신뢰하는 모델 제공자라면 ZDR은 있으면 좋은 정도다. 필수 조건이 아니다.
- 판단 모델 인터페이스는 jev API 형태(choice, score, noul)로 통일한다. jev, Clef-Flash, OpenAI Decisions, Gemini Decisions를 같은 코드로 바꿔 끼운다.
- 후보: OpenAI decision, Gemini decision, jev, Gemini Hydrogen, OpenAI luna
  - jev는 TypeSafe의 결정 모델이다. state와 타입이 정해진 질문(choice, score, noul)을 받아 구조화된 답과 확률을 돌려준다. (docs.typesafe.ai) 호스팅 API만 있고 가중치는 공개되지 않았다. (2차 출처: dev.to, 2026-11-19)
  - Gemini 4 Hydrogen은 에이전틱 작업용 빠른 모델이다. (deepmind.google 모델 카드, 2026-11-12)
  - 각 후보의 ZDR과 로컬 실행 조사 결과는 [routing-models.md](routing-models.md)에 있다.

## 스레드

- 스레드(thread)는 에이전트의 실행 상태다.
- 스레드는 통상적인 에이전트 대화다.
- 스레드를 저장하고 이어 가는 일은 자체 구현한 얇은 내구성 계층이 맡는다. 범위는 이벤트 저널, 스레드 기록, 백엔드 세션 id다.
- 이벤트 저널은 주 단위로 rotate한다.
- 이벤트와 전달 기록은 저널에 쓴 다음 코어의 SQLite store에도 쓴다. 다시 켜지면 남은 일을 store에서 찾고, store를 쓸 수 없으면 저널만으로 이어 간다.
- 인터페이스는 이벤트를 디스크에 적은 뒤에야 출처에 받았다고 답한다. 출처가 준 id가 이벤트의 id라서, 출처가 같은 메시지를 다시 보내도 한 번만 처리한다.
- 스레드가 읽은 도구, 이벤트 출처, 다른 스레드, 메모는 이름만 store에 남긴다. 읽은 내용은 적지 않는다.
- 전달 기록은 목적지(스레드, 인터페이스)별로 쓴다. 목적지가 종료되면 그 기록을 archive한다.
- 스레드는 에이전트가 스스로 마친다. 에이전트는 MCP 도구로 handoff 또는 exit 중 하나를 호출해 마친다.
  - handoff: 같은 스레드에서 새 백엔드 세션을 handoff 문서로 시작한다.
  - exit: 스레드를 종료하고 그 스레드의 기록을 archive한다.
- 오케스트레이터는 중복을 거른다. 이미 처리한 이벤트는 다시 전달하지 않는다. 다시 전달된 `receive()`가 같은 후속 이벤트를 또 보내면 버린다.
- 인터페이스는 외부 부작용의 중복을 이벤트 id로 거른다.
- 긴 스레드는 compaction(대화 요약으로 교체)하지 않는다. handoff로 이어 간다: 에이전트가 handoff 문서를 쓰고, 같은 스레드에서 새 백엔드 세션을 그 문서로 시작한다.
- handoff는 에이전트가 직접 결정한다. 에이전트는 MCP 도구로 handoff를 시작한다.
- 토큰 사용률은 외부 관측자가 지켜본다. 사용률에 따라 관측자가 이벤트를 넣는다. 그 이벤트도 오케스트레이터가 라우트한다.
- 관측 기준은 컨텍스트 창의 70%(설정 `observer.usageThreshold`)와 12만 토큰(`src/main.ts`의 `maxTokens`) 중 먼저 닿는 쪽이다. 이벤트는 `usage.threshold`이고, 백엔드 세션마다 한 번 보낸다.

## control panel

- control panel on server가 필요하다.
- 보여 줄 것과 할 수 있는 것:
  - Unspecified 처리함: 이벤트마다 스레드로 보내기, 버리기
  - 현황 보기: 열린 스레드와 토큰 사용률, 예약, 답을 기다리는 질문, 최근 저널
  - 연결 상태: 외부 MCP 서버, 이벤트 출처, 로그인이 필요한 연결
- 처음에는 host 브라우저에서만 연다.

> **Draft:** server는 orchestrator를 가진 host로 읽었다.

## 설정

- 설정은 플랫폼별 적절한 파일에 저장한다.
- 필요하면 keychain 등 플랫폼 보안 저장소를 쓴다.
- 환경변수는 거의 쓰지 않는다.
- 플랫폼별 경로: macOS `~/Library/Application Support/rhobot/`, Linux 설정 `$XDG_CONFIG_HOME/rhobot`·데이터 `$XDG_DATA_HOME/rhobot`, Windows `%APPDATA%\rhobot`.
- 설정 파일은 JSON이다. 비밀이 아닌 값(라우터 주소, 모델 이름)과 프롬프트 경로를 둔다.
- 라우터는 설정의 `router.backend`로 고른다: `claude`(기본, Claude 구독 토큰, 모델 기본 `haiku`) 또는 `jev`(TypeSafe, 라우터 API 키 필요). 키는 jev를 고를 때만 요구한다.
- 비밀값(Claude 토큰, 라우터 API 키, Telegram 봇 토큰)은 플랫폼 보안 저장소에 둔다. 접근은 `@napi-rs/keyring`으로 한다.
- 비밀값이 없으면 사용자에게 물어서 받고 보안 저장소에 저장한다.

## 실행 환경

- 실행 환경(environment)은 스레드가 생성되는 곳이다.
- 실행 환경은 호스트와 독립적이다.
- 로컬 컴퓨터를 실행 환경으로 쓸 수 있다.
- 클라우드 환경(예: Amp orb)도 실행 환경으로 존재한다.
- 클라우드 환경과 SSH 데몬을 위한 별도 통합은 만들지 않는다. 의도한 동작이다.
- 클라우드 환경과는 메시지로 대화한다.
- 클라우드 환경의 결과는 실제 산출물(GitHub PR, Jira 카드 등)로 받는다.
