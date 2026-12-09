# Agent 정의

스레드는 agent 정의 하나로 돈다. 정의는 모델, 프롬프트, 도구를 정한다. 모든 스레드에 agent가 있다(비지 않는다).

## 정의

- 내장: `opus`, `sonnet`, `haiku`. 모델 이름과 같고, 추가 프롬프트가 없으며, 도구 제한도 없다.
- 사용자 정의: `<config>/agents/<id>/AGENT.md` 폴더 하나에 하나. 폴더 이름이 id다. 같은 이름의 폴더는 내장 정의를 덮어쓴다(model을 생략하면 내장 모델 유지).
- 파일은 쓸 때마다 다시 읽는다(재시작 불필요). 깨진 폴더는 건너뛰고 로그에 한 번 남긴다.

```markdown
---
description: Jira 카드 정리와 상태 이동 전담. 코드 수정이나 조사는 맡지 않는다   # 라우터가 고를 때 읽는 설명
model: sonnet                                       # 생략 시 opus (내장 덮어쓰기면 그 모델)
tools: jira, web                                    # 생략 시 전부. 그룹: jira, github, web, self, hub
---
본문은 base 프롬프트(config/agent-thread.md) 뒤에 "# Agent: <id>" 제목과 함께 붙는다.
```

키는 Claude Code subagent(`.claude/agents/*.md`)와 맞췄다. `name`처럼 모르는 키는 무시한다. `tools`는 도구 이름이 아니라 위 그룹 이름이다. 핵심 도구(메시지, 예약, 요청, handoff, exit)는 늘 켜져 있다.

`settings.json`의 `defaultAgent`(기본 `opus`)는 아무도 고르지 않았을 때 쓰는 정의다.

## 설명 쓰기: 정의 설명과 모델 설명

라우터는 agent마다 "정의 설명 [모델 이름: 모델 설명]" 한 줄을 받는다. 두 설명은 맡는 내용이 다르다.

- **정의 설명**(`description`): 이 정의가 모델 위에 더하는 것만 쓴다. 맡는 업무, 전용 프롬프트의 성격, 도구 제한, 맡지 않는 일. 모델의 속도나 능력은 쓰지 않는다. 내장 정의의 설명은 "범용 정의"뿐이다.
- **모델 설명**: 모델이 맡을 일과 피할 일, 속도와 비용이다. 내장 값(`opus`, `sonnet`, `haiku`)이 코드(`BUILTIN_MODEL_NOTES`)에 있고, `settings.json`의 `models`가 항목을 더하거나 덮어쓴다(재시작 시 반영).

```json
"models": {
  "opus[1m]": "opus와 같고 컨텍스트 창이 1M이다. 맡길 일: 큰 저장소나 긴 문서를 한 번에 봐야 하는 일"
}
```

모델 이름으로 설명을 찾을 때는 정확히 같은 이름을 먼저 보고, 없으면 이름에 든 Claude 계열(`claude-sonnet-5` → `sonnet`)의 설명을 쓴다. 둘 다 없으면 이름만 보인다. 다른 백엔드의 모델을 추가할 때는 `models`에 설명을 꼭 넣는다.

## 고르기

agent는 늘 라우터가 고른다(`agent.choose`). 사람이 고르거나 바꾸는 기능은 없다(패널은 보여 주기만 한다).

- 스레드를 열 때: 여는 이벤트(패널 새 채팅의 첫 메시지 포함)를 보고 고른다. 실패하거나 없는 id를 내면 `defaultAgent`를 쓴다.
- handoff할 때: 세션이 `handoff(document, agent_description)`를 부르면 라우터가 agent_description(need)과 문서(brief)를 보고 다음 agent를 고른다. 실패하거나 없는 id를 내면 지금 agent를 유지한다. 어느 쪽이든 다음 세션은 문서만 들고 새로 시작한다(컴팩션 없음). agent_description이 없으면 같은 agent로 이어 간다.
- 라우터가 고른 agent에는 `auto` 표시가 붙는다.

## 세션 고정과 강제 handoff

세션은 시작할 때의 설정(정의 id, 모델, 도구, 합성된 시스템 프롬프트의 sha256)을 스냅숏으로 기록한다. 프롬프트 원문은 `<data>/prompts/<sha>.md`에 둔다.

다음 경우에는 다음 턴 전에 옛 세션이 옛 설정 그대로 handoff 문서를 쓰고, 그 문서로 새 설정의 세션이 시작된다.

- 스레드의 agent가 바뀌었는데 옛 세션이 살아 있는 경우(handoff 기록 전에 멈춘 경우 등)
- 정의(모델, 도구, AGENT.md 본문)가 바뀐 경우
- base 프롬프트가 바뀐 경우

이 handoff는 사용자에게 아무것도 보내지 않는다. 세션 도중에 설정이 바뀌는 일은 없다.

agent가 생기기 전의 세션은 handoff 없이 현재 설정을 스냅숏으로 받아 이어 간다.
