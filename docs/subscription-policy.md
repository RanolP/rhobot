# 구독 사용 약관 확인 (2026-11-27 조회)

rhobot이 구독을 직접 쓰는 설계(spec.md "모델 접근")가 각 제공자의 약관과 맞는지 공식 페이지에서 확인한 결과다. 인용은 원문 그대로다.

## Anthropic Claude

- `claude setup-token`은 1년짜리 토큰을 발급한다. (https://code.claude.com/docs/en/authentication) "generate a one-year OAuth token with claude setup-token"
- 제품에서 구독 자격증명을 쓰는 것은 금지다. (https://code.claude.com/docs/en/legal-and-compliance) "Developers building products or services that interact with Claude's capabilities, including those using the Agent SDK, should use API key authentication through Claude Console or a supported cloud provider. Anthropic does not permit third-party developers to offer Claude.ai login into their own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users. Moreover, developers may not collect, store, or intermediate Claude.ai credentials or session tokens"
- 허용 범위: "Nor does it prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription"
- 계정 공유는 금지다. (https://www.anthropic.com/legal/consumer-terms) "You may not share your Account login information (...) You also may not make your Account available to anyone else."
- Hermes에 1년 토큰을 넣어 Agent SDK로 부르는 것이 괜찮다는 Anthropic 공식 문장은 찾지 못했다. 가장 가까운 것은 아래 지원 문서다. Nous는 설치된 Claude Code를 거쳐 Hermes를 돌리는 실험 플러그인 `claude-subscription-directsdk`를 낸다. (2차 출처: https://everpod.ai/guides/claude-subscription-hermes-pi-opencode, 2026-11-19 갱신)
- 고객센터 문서는 서드파티 도구 사용을 Anthropic 재량으로 허용하고, 사용량을 usage credits에서 차감할 수 있다고 적는다. 정체를 Claude Code로 위장하는 도구는 금지다. "Use of third-party tools that misrepresent their identity to Anthropic's servers, attempt to route third-party traffic against subscription limits, or otherwise violate applicable terms or policies is prohibited" (hermes-agent 이슈 71575 댓글에 인용된 문장, 원문 페이지는 직접 읽지 않았다.)
- Agent SDK와 `claude -p`는 구독 한도에서 차감된다. (https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan, 2026-10-07 갱신) 이 문서는 과금 설명이며 허용 근거가 아니다.

## Google Antigravity

- 서드파티 소프트웨어로 접근하면 계정 정지 사유다. (https://antigravity.google/terms 6항) "Using third party software, tools, or services to access the Service (e.g. using OpenClaw with Antigravity OAuth) is a breach of this Agreement. Such actions may be grounds for suspension or termination of your Antigravity and/or Gemini CLI accounts."
- FAQ: "Wrapping `agy` inside third-party coding agents or applications, or automating account rotation, is not supported under consumer plans." (https://antigravity.google/docs/faq)
- ACP 허용 범위는 Google 직원의 포럼 답변에만 있다. (https://discuss.ai.google.dev/t/a-question-regarding-the-usage-limitations-of-antigravity-acp/202556, 2026-11-19) 허용: "An editor or thin interactive client where Antigravity is the agent". 금지: "Wrapping `agy acp` in an outer harness that injects its own system prompt, serialized tool definitions, replayed history, or automated loops violates Section 6 and risks rate limits or account suspension."
- 서드파티 하네스의 공식 경로는 `gemini-api-key` 또는 `agent-platform`이다.

## OpenAI Codex

- 오픈소스 또는 로컬 호스팅 앱은 "Sign in with ChatGPT"로 사용자의 ChatGPT 플랜을 쓸 수 있다. (https://developers.openai.com/siwc/token-sharing-open-source) 유료이거나 원격 호스팅이면 별도 절차가 필요하다. 그 절차의 이름은 확인하지 못했다.
- 공식 레시피: OAuth 액세스 토큰을 `ACCESS_TOKEN`으로 `codex app-server`에 넘긴다. (https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server)
- 계정 공유는 금지다. (https://openai.com/policies/terms-of-use/) "You may not share your account credentials or make your account available to anyone else"

## 확인하지 못한 것

- Agent SDK가 `CLAUDE_CODE_OAUTH_TOKEN`을 받는지 SDK 문서에서 직접 확인하지 못했다.
- Grok은 조사하지 않았다. (사용자가 나중으로 미뤘다.)
