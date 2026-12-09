# rhobot

rhobot은 봇을 호스팅하는 셀프호스트 AI 플랫폼이다. 설계는 [`docs/spec.md`](docs/spec.md)에 있다.

## 사용 범위

rhobot은 개인 셀프호스트 전용이다. 각자 자기 기기에서 자기 계정으로만 돌린다. 호스팅 서비스로 제공하거나 남의 계정을 대신 연결하는 용도로 쓰지 않는다.

Claude 스레드는 `claude setup-token`으로 발급한 본인의 구독 토큰을 쓴다. 이 방식이 각 제공자 약관과 어떻게 맞물리는지는 [`docs/subscription-policy.md`](docs/subscription-policy.md)에 원문 인용과 함께 정리했다. 약관 준수 여부는 사용자가 직접 판단한다.

## 실행

```sh
pnpm install
pnpm set-secret   # 필요한 비밀값을 OS 키체인에 저장한다
pnpm start
```

## 라이선스

[MIT](LICENSE)
