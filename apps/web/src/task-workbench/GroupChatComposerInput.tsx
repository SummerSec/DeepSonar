import type { HumanOpenUIFormValues } from "@deepsonar/shared-types";
import { UploadSimple } from "@phosphor-icons/react";
import { Send } from "kubai-icons-react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { ActionButton } from "../components/interactions/ActionPrimitives";
import { InlineOpenUIHumanFormBody } from "../components/openui-human/InlineOpenUIHumanFormSlot";
import type { HumanFormDraftState } from "../components/openui-human/OpenUIHumanFormRenderer";
import { HUMAN_MESSAGE_MAX_LENGTH } from "../human-messages";

export interface GroupChatComposerInputProps {
  fileRef: RefObject<HTMLInputElement | null>;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  busy: boolean;
  canSend: boolean;
  filesCount: number;
  maxAttachments: number;
  draft: string;
  activeComposerMode: "form" | "text";
  validOpenUIForm: string | null;
  formDisabled: boolean;
  showFormValidation: boolean;
  formValues: HumanOpenUIFormValues;
  onDraftChange: (value: string) => void;
  onAddFiles: (files: FileList | null) => void;
  onSubmit: () => void;
  onFormValuesChange: Dispatch<SetStateAction<HumanOpenUIFormValues>>;
  onFormDraftChange: (draft: HumanFormDraftState) => void;
  onFormInvalid: () => void;
}

/** 群聊底部输入区：在 OpenUI 结构化表单与自由文本输入框之间切换，并复用附件上传与发送操作栏。 */
export function GroupChatComposerInput({
  fileRef,
  inputRef,
  busy,
  canSend,
  filesCount,
  maxAttachments,
  draft,
  activeComposerMode,
  validOpenUIForm,
  formDisabled,
  showFormValidation,
  formValues,
  onDraftChange,
  onAddFiles,
  onSubmit,
  onFormValuesChange,
  onFormDraftChange,
  onFormInvalid,
}: GroupChatComposerInputProps) {
  const composerActions = (
    <div className="ds-pi-composer-actions">
      <input
        ref={fileRef}
        type="file"
        multiple
        className="hidden"
        disabled={busy || filesCount >= maxAttachments}
        onChange={(e) => onAddFiles(e.target.files)}
        aria-label="添加群聊附件"
      />
      <button
        type="button"
        disabled={busy || filesCount >= maxAttachments}
        onClick={() => fileRef.current?.click()}
        title="添加附件（先上传至项目共享资产）"
        aria-label="添加附件"
        className="ds-pi-composer-icon-btn"
      >
        <UploadSimple size={14} />
      </button>
      <ActionButton
        variant="primary"
        size="xs"
        busy={busy}
        busyLabel="发送中…"
        disabled={!canSend}
        onClick={onSubmit}
        icon={<Send size={13} trigger="auto" />}
        className="ds-pi-composer-send"
      >
        发送
      </ActionButton>
    </div>
  );

  if (activeComposerMode === "form" && validOpenUIForm) {
    return (
      <>
        <InlineOpenUIHumanFormBody
          source={validOpenUIForm}
          disabled={formDisabled}
          showValidation={showFormValidation}
          values={formValues}
          onValuesChange={onFormValuesChange}
          onDraftChange={onFormDraftChange}
          onInvalid={onFormInvalid}
        />
        <div className="ds-pi-composer-row justify-end">{composerActions}</div>
      </>
    );
  }

  return (
    <div className="ds-pi-composer-row">
      <span className="ds-pi-prompt-sigil" aria-hidden="true">›</span>
      <textarea
        ref={inputRef}
        aria-label="在任务群聊发送消息"
        value={draft}
        disabled={busy}
        maxLength={HUMAN_MESSAGE_MAX_LENGTH}
        rows={2}
        onChange={(e) => onDraftChange(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            onSubmit();
          }
        }}
        placeholder="直接输入默认发给 Hub；输入 @活跃成员 定向注入（⌘/Ctrl + Enter 发送）…"
        className="ds-pi-composer-input"
      />
      {composerActions}
    </div>
  );
}
