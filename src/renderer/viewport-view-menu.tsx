import { ViewportController } from "./viewport-controller"
import type { OverlayOptions } from "./viewport-overlays"
import { UIScreenSizes } from "../protocol/editor-view-ui"
const labels:Record<keyof OverlayOptions,string>={grid:"Grid",colliders:"Selected colliders",allColliders:"All colliders",bounds:"All bounds",icons:"Light and camera icons",ranges:"Light ranges",navigation:"Selected navigation surface"}
export function ViewportViewMenu({viewport,enabled,onUsed}:{viewport:ViewportController;enabled:boolean;onUsed?():void}) {
  viewport.overlayVersion.value
  const options=viewport.viewPreferences.value.overlays,camera=viewport.camera
  return <details class="viewport-view-menu">
    <summary aria-label="Viewport view and gizmos">View / Gizmos</summary>
    <div role="group" aria-label="Viewport view options">
      <label><input type="checkbox" disabled={!enabled} checked={camera.orthographic} onChange={e=>viewport.setOrthographic((e.target as HTMLInputElement).checked)} />Orthographic</label>
      <label><input type="checkbox" disabled={!enabled} checked={camera.mode2D} onChange={e=>viewport.set2D((e.target as HTMLInputElement).checked)} />2D mode</label>
      <label>Axis view <select aria-label="Axis view" disabled={!enabled} value="" onChange={e=>{viewport.setAxis((e.target as HTMLSelectElement).value as "front");onUsed?.()}}>
        <option value="" disabled>Choose view</option>
        {["front","back","left","right","top","bottom"].map(axis=><option value={axis}>{axis}</option>)}
      </select></label>
      <button type="button" disabled={!enabled || !viewport.target.value} onClick={()=>{viewport.alignViewToSelected();onUsed?.()}}>Align view to selected</button>
      <label title={viewport.canViewOptions ? "Draw the editor view as wireframe (not saved in the scene; some backends ignore it)" : "The editor host doesn't support wireframe"}>
        <input type="checkbox" disabled={!enabled || !viewport.canViewOptions} checked={viewport.viewPreferences.value.wireframe} onChange={e=>viewport.setWireframe((e.target as HTMLInputElement).checked)} />Wireframe</label>
      <fieldset class="viewport-ui-options"><legend>Game UI</legend>
        <label title={viewport.canViewUI ? "Draw the screen-space canvases in the scene, a unit a pixel, the bottom-left corner at the origin (not saved in the scene)" : "The editor host can't draw the game's UI in the editor view (it needs protocol 1.46.0)"}>
          <input type="checkbox" disabled={!enabled || !viewport.canViewUI} checked={viewport.viewPreferences.value.ui} onChange={e=>viewport.setUI((e.target as HTMLInputElement).checked)} />Show game UI</label>
        <label>Screen <select aria-label="Game UI screen size" disabled={!enabled || !viewport.canViewUI}
          value={UIScreenSizes.findIndex(s=>s.width===viewport.viewPreferences.value.uiSize.width && s.height===viewport.viewPreferences.value.uiSize.height)}
          onChange={e=>{const size=UIScreenSizes[Number((e.target as HTMLSelectElement).value)];if(size)viewport.setUISize(size)}}>
          {UIScreenSizes.findIndex(s=>s.width===viewport.viewPreferences.value.uiSize.width && s.height===viewport.viewPreferences.value.uiSize.height)<0 &&
            <option value={-1} disabled>{viewport.viewPreferences.value.uiSize.width} x {viewport.viewPreferences.value.uiSize.height}</option>}
          {UIScreenSizes.map((s,i)=><option value={i}>{s.label}</option>)}
        </select></label>
        <button type="button" disabled={!enabled || !viewport.canViewUI || !viewport.viewPreferences.value.ui} title="Look at the game's UI in 2D mode" onClick={()=>{viewport.frameUI();onUsed?.()}}>Frame UI</button>
      </fieldset>
      <fieldset><legend>Gizmos (overlays draw through objects)</legend>
        {(Object.keys(labels) as Array<keyof OverlayOptions>).map(key=><label><input type="checkbox" disabled={!enabled} checked={options[key]} onChange={e=>viewport.setOverlay(key,(e.target as HTMLInputElement).checked)} />{labels[key]}</label>)}
      </fieldset>
      <fieldset><legend>Camera bookmarks for this scene</legend>
        {Array.from({length:9},(_,i)=><div class="viewport-bookmark-row"><span>{i+1}</span>
          <button type="button" disabled={!enabled} title={`Ctrl+Shift+${i+1}`} onClick={()=>viewport.bookmark(i+1,true)}>Save {i+1}</button>
          <button type="button" disabled={!enabled || !viewport.hasBookmark(i+1)} title={`Shift+${i+1}`} onClick={()=>{viewport.bookmark(i+1,false);onUsed?.()}}>Recall {i+1}</button>
        </div>)}
      </fieldset>
    </div>
  </details>
}
