# 手动入口。仅 live 需要已登录的 Codex CLI，默认目标不调用模型。
.PHONY: test dry-run live compare

test:
	python3 ../../scripts/test_review_eval.py

dry-run:
	python3 ../../scripts/review-eval.py --dry-run $(ARGS)

live:
	python3 ../../scripts/review-eval.py $(ARGS)

compare:
	python3 ../../scripts/review-eval.py --compare $(A) $(B)
