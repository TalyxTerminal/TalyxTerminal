import { useContext, useLayoutEffect, useRef, type ComponentProps } from "react";
import { TxInput, TxSelect } from "@talyx/sdk";
import { FieldContext } from "./draft";
import { t } from "../i18n";

export function PropertyInput({problem, ...props}: ComponentProps<typeof TxInput> & {problem?:string}) {
  const scope = useContext(FieldContext);
  const input = useRef<HTMLInputElement>(null);
  const invalid = props["aria-invalid"];
  useLayoutEffect(() => {
    const field = input.current;
    if (scope && field && invalid && invalid !== "false") {
      return scope.draft.invalidField(() => {
        scope.reveal();
        field.closest(".tx-params-group[data-closed]")?.querySelector<HTMLElement>(":scope > h4")?.click();
        requestAnimationFrame(() => {
          if (field.isConnected) {
            field.focus();
            field.scrollIntoView({block:"center"});
          }
        });
        return field.getAttribute("aria-label") || t("Parameters");
      });
    }
  }, [invalid, scope]);
  return (
    <span className={problem ? "qd-invalid" : "qd-field"}>
      <TxInput {...props} ref={input} />
      {problem && <span role="alert" className="fx-attn">{problem}</span>}
    </span>
  );
}

export { TxSelect as PropertySelect };
