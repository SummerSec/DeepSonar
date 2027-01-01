// 角色工作台也有常驻 listbox。只让位给已展开的控件和实际弹出层。
export function hasOpenPopup(doc: Document): boolean {
  return Boolean(doc.querySelector(
    '[aria-haspopup="listbox"][aria-expanded="true"], .searchable-select-popup, .datetime-local-popup, .ds-col-popover, .command-panel',
  ));
}

// 命令菜单和消息面板在应用内挂载，详情抽屉可能挂在 body 末尾。
// 先按实际层级让位，同层只让最后一个窗口处理，焦点可以留在底层。
export function ownsDrawerEscape(event: KeyboardEvent, self: HTMLElement | null): boolean {
  if (
    !self || event.key !== "Escape" || event.defaultPrevented || event.isComposing ||
    event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey
  ) return false;
  const doc = self.ownerDocument;
  if (doc.querySelector('[role="alertdialog"]') || hasOpenPopup(doc)) return false;
  const dialogs = Array.from(doc.querySelectorAll('[role="dialog"][aria-modal="true"]'));
  const foreground = dialogs.filter((element) => !element.hasAttribute("data-motion-drawer"));
  return (foreground.at(-1) ?? dialogs.at(-1)) === self;
}
