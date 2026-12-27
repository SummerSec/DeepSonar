import {
  formatHumanOpenUIFormReply,
  hasAnyHumanFormInput,
  missingRequiredHumanFormFields,
  validateHumanOpenUIFormSource,
  type HumanOpenUIFormField,
  type HumanOpenUIFormValues,
} from "@deepsonar/shared-types";
import { Renderer, type OpenUIError } from "@openuidev/react-lang";
import { Component, useCallback, useEffect, useMemo, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { HumanFormContext, openuiHumanFormWebLibrary } from "./library";

export interface HumanFormDraftState {
  formattedBody: string;
  missingRequired: HumanOpenUIFormField[];
  hasInput: boolean;
}

class HumanFormBoundary extends Component<{ onFail: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch() {
    this.props.onFail();
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}

export function OpenUIHumanFormRenderer({
  source,
  readOnly = false,
  disabled = false,
  showValidation = false,
  onDraftChange,
  onInvalid,
  values: controlledValues,
  onValuesChange,
}: {
  source: string;
  readOnly?: boolean;
  disabled?: boolean;
  showValidation?: boolean;
  onDraftChange?: (draft: HumanFormDraftState) => void;
  onInvalid?: () => void;
  values?: HumanOpenUIFormValues;
  onValuesChange?: Dispatch<SetStateAction<HumanOpenUIFormValues>>;
}) {
  const [internalValues, setInternalValues] = useState<HumanOpenUIFormValues>({});
  const [runtimeFailed, setRuntimeFailed] = useState(false);

  const values = controlledValues ?? internalValues;
  const validation = useMemo(() => validateHumanOpenUIFormSource(source), [source]);
  const fields = validation.ok ? validation.fields : [];

  useEffect(() => {
    setRuntimeFailed(false);
  }, [source]);

  useEffect(() => {
    if (!validation.ok || runtimeFailed) {
      onInvalid?.();
    }
  }, [onInvalid, runtimeFailed, validation.ok]);

  useEffect(() => {
    if (!validation.ok || runtimeFailed || !onDraftChange) return;
    onDraftChange({
      formattedBody: formatHumanOpenUIFormReply(fields, values),
      missingRequired: missingRequiredHumanFormFields(fields, values),
      hasInput: hasAnyHumanFormInput(fields, values),
    });
  }, [fields, onDraftChange, runtimeFailed, validation.ok, values]);

  const setFieldValue = useCallback(
    (name: string, value: string | string[]) => {
      const update = (prev: HumanOpenUIFormValues): HumanOpenUIFormValues => ({ ...prev, [name]: value });
      if (onValuesChange) onValuesChange(update);
      else setInternalValues(update);
    },
    [onValuesChange],
  );

  const handleError = useCallback((errors: OpenUIError[]) => {
    if (errors.some((err) => err.severity !== "warning")) {
      setRuntimeFailed(true);
    }
  }, []);

  const contextValue = useMemo(
    () => ({ values, setFieldValue, readOnly, disabled, showValidation }),
    [disabled, readOnly, setFieldValue, showValidation, values],
  );

  if (!validation.ok || runtimeFailed) {
    return null;
  }

  return (
    <HumanFormBoundary key={source.slice(0, 64) + source.length} onFail={() => setRuntimeFailed(true)}>
      <HumanFormContext.Provider value={contextValue}>
        <Renderer
          response={source}
          library={openuiHumanFormWebLibrary}
          onError={handleError}
        />
      </HumanFormContext.Provider>
    </HumanFormBoundary>
  );
}
