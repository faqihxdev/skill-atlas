import type { MouseEvent } from "react";
import type { AtlasLink } from "../../../shared/atlasLinks.ts";
import { useChatStore } from "../../shared/state/chatStore.ts";
import { useUi } from "../../shared/state/ui.ts";
import type { AtlasIndex } from "../../shared/utils/atlasIndex.ts";
import { previewHandlers } from "../../shared/utils/mapPreview.ts";
import { openAtlasLink } from "../../shared/utils/navigation.ts";

/** What every link from Chat into the atlas shares: it previews its card on the map, then opens it. */
export function atlasLinkProps(index: AtlasIndex, link: AtlasLink) {
  return {
    href: `?node=${encodeURIComponent(link.nodeId)}`,
    "data-atlas-link": link.nodeId,
    ...previewHandlers([link.nodeId], "chat"),
    onClick: (event: MouseEvent<HTMLAnchorElement>) => {
      event.preventDefault();
      useUi.getState().clearMapPreview("chat");
      openAtlasLink(index, link, () => useChatStore.getState().dismiss());
    },
  };
}
