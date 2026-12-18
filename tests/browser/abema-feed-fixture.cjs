// ABEMA watch page as seen on 2026-12-16 and later: the side panel first shows
// program details (with a comment counter), and comments are requested only after
// the footer comment button is pressed. Pressing it again returns to the details.
function abemaFeedFixture({ title = 'ABEMA NEWS' } = {}) {
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>${title}</title>
  <style>
    [hidden] { display: none !important; }
    body { margin: 20px; }
    .com-tv-FeedSidePanel { position: fixed; right: 0; top: 0; width: 360px; height: 480px; }
    .com-tv-CommentBlock { height: 240px; overflow-y: auto; }
    .com-tv-CommentBlock li { height: 40px; }
    .com-tv-LinearFooter { position: fixed; bottom: 0; left: 0; }
    button { padding: 12px; }
  </style></head><body><h1>${title}</h1>
  <aside class="com-tv-FeedSidePanel">
    <div class="com-tv-FeedProgramDetailContainerView" id="detail">
      <h2>番組情報</h2>
      <div class="com-tv-FeedProgramDetailCommentCounter"><span>コメント</span><span>1,234</span></div>
      <p class="com-tv-FeedProgramDetailDescription">番組の説明</p>
    </div>
    <div class="com-tv-CommentArea" id="area" hidden>
      <div class="com-tv-CommentBlock" id="block"><ul id="rows"></ul></div>
      <form class="com-o-CommentForm"><textarea placeholder="コメントを書く"></textarea></form>
    </div>
  </aside>
  <footer class="com-tv-LinearFooter">
    <div class="com-tv-LinearFooterCommentButton"><button type="button" id="commentButton">
      <svg aria-label="コメント数" width="24" height="24"><use href="/assets/images/icons/action/comment.svg#svg-body"></use></svg>
      <span>1,234</span>
    </button></div>
  </footer>
  <script>
    window.fixture = { commentClicks: 0 };
    const detail = document.getElementById('detail');
    const area = document.getElementById('area');
    document.getElementById('commentButton').onclick = () => {
      fixture.commentClicks++;
      // Rendering is asynchronous. A second click before or after it toggles back.
      setTimeout(() => {
        const open = area.hidden;
        area.hidden = !open;
        detail.hidden = open;
        if (open && !document.getElementById('rows').children.length) {
          for (let i = 0; i < 3; i++) {
            const row = document.createElement('li');
            row.textContent = 'コメント' + i;
            document.getElementById('rows').appendChild(row);
          }
        }
      }, 200);
    };
    window.commentAreaOpen = () => !area.hidden;
  </script></body></html>`;
}

module.exports = { abemaFeedFixture };
