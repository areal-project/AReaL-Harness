import { Button } from "@areal/ui-web";
import type { PresentedError } from "./errors/errorCopy.js";
import type { ReviewScope } from "./gitReviewState.js";
import { useI18n } from "./i18n/IntlProvider.js";
import { ReviewEmptyGlyph } from "./interfaceIcons.js";
import { Disclosure } from "@areal/ui-web";

export interface ReviewStatusFlags {
  nonGit: boolean;
  truncated: boolean;
  inProgress: boolean;
  turnStatus?: "failed" | "interrupted";
}

export const EMPTY_REVIEW_FLAGS: ReviewStatusFlags = {
  nonGit: false,
  truncated: false,
  inProgress: false,
};

export function GitPaneErrorView({
  presented,
  onRetry,
}: {
  presented: PresentedError;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="flex flex-col gap-2 p-3">
      <p role="alert" className="text-ui-base text-destructive whitespace-pre-wrap">
        {presented.message}
      </p>
      {presented.detail && (
        <div className="text-ui-sm text-foreground-subtle">
          <Disclosure
            variant="text-action"

            title={<span>{t("review.error.details")}</span>}
          >
            <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words font-mono text-ui-xs">
              {presented.detail}
            </pre>
          </Disclosure>
        </div>
      )}
      {presented.retryable && (
        <div>
          <Button variant="secondary" size="sm" onClick={onRetry}>
            {t("review.error.retry")}
          </Button>
        </div>
      )}
    </div>
  );
}

export function GitPaneEmptyView({
  scope,
  flags,
  notice,
  hasUnavailableFiles,
  unavailableHeading,
  hasTurn,
  onSelectScope,
  onRefresh,
}: {
  scope: ReviewScope;
  flags: ReviewStatusFlags;
  notice: string;
  hasUnavailableFiles: boolean;
  unavailableHeading: string;
  hasTurn: boolean;
  onSelectScope: (next: ReviewScope) => void;
  onRefresh: () => void;
}) {
  const { t } = useI18n();
  if (flags.nonGit) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-foreground-subtle">
        <ReviewEmptyGlyph className="review-empty-illustration" />
        <div className="review-empty-copy">
          <p className="review-empty-heading">{t("review.empty.nonGit.title")}</p>
          <p className="review-empty-description">
            {notice || t("review.empty.nonGit.description")}
          </p>
        </div>
        {hasTurn && (
          <Button variant="secondary" size="sm" onClick={() => onSelectScope("last-turn")}>
            {t("review.empty.nonGit.viewTurn")}
          </Button>
        )}
      </div>
    );
  }
  if (flags.turnStatus) {
    return (
      <div
        role="status"
        className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-foreground-subtle"
      >
        <ReviewEmptyGlyph className="review-empty-illustration" />
        <div className="review-empty-copy">
          <p className="review-empty-heading">{t(`review.empty.${flags.turnStatus}`)}</p>
          <p className="review-empty-description">{t("review.empty.incomplete")}</p>
        </div>
      </div>
    );
  }
  if (flags.inProgress) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-foreground-subtle">
        <ReviewEmptyGlyph className="review-empty-illustration" />
        <div className="review-empty-copy">
          <p className="review-empty-heading">{t("review.empty.inProgress.title")}</p>
          <p className="review-empty-description">
            {notice || t("review.empty.inProgress.description")}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button variant="secondary" size="sm" onClick={() => onSelectScope("unstaged")}>
            {t("review.empty.inProgress.viewUnstaged")}
          </Button>
          <Button variant="outline" size="sm" onClick={onRefresh}>
            {t("review.empty.refresh")}
          </Button>
        </div>
      </div>
    );
  }
  if (scope === "staged") {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-foreground-subtle">
        <p className="text-ui-base font-medium text-foreground">{t("review.empty.staged.title")}</p>
        <p className="text-ui-base">{t("review.empty.staged.description")}</p>
        <Button variant="secondary" size="sm" onClick={() => onSelectScope("branch")}>
          {t("review.empty.staged.viewBranch")}
        </Button>
      </div>
    );
  }
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-foreground-subtle">
      <ReviewEmptyGlyph className="review-empty-illustration" />
      <div className="review-empty-copy">
        <p className="review-empty-heading">
          {hasUnavailableFiles ? unavailableHeading : t("review.empty.noChanges.title")}
        </p>
        <p className="review-empty-description">
          {hasUnavailableFiles || notice ? notice : t("review.empty.noChanges.description")}
        </p>
      </div>
    </div>
  );
}
