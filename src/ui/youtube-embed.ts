// The YouTube iframe, as one function — so Preview and the video-link review embed a video the same
// way, into the same stage.
//
// The embed keeps YouTube's own controls (see CLAUDE.md, Media Playback): driving an iframe means
// talking to it over an interface YouTube doesn't guarantee, and the failure mode is a player that
// goes dead the day they change it. So this is the whole of it — a src and the permissions the
// player asks for — and anything a caller wants to know about playback it has to infer from outside
// the frame, the way Preview's lock does off window blur.

export function renderYouTubeEmbed(stageEl: HTMLElement, videoId: string): HTMLIFrameElement {
	return stageEl.createEl('iframe', {
		cls: 'downlink-preview-youtube-embed',
		attr: {
			src: `https://www.youtube.com/embed/${videoId}`,
			allow: 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share',
			allowfullscreen: 'true',
			frameborder: '0',
		},
	});
}
