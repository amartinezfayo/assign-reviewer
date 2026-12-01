// Catch-up pass for review transitions that GitHub dropped. See the
// README for when it acts and when it stands down.

const loadCourt = require('./court.js');

const catchUpWindowMs = 24 * 60 * 60 * 1000;
const courtMovingStates = ['approved', 'changes_requested', 'commented'];
const anyReviewAge = 0; // the epoch, so no review is too old to act on

// `requested` is the pull request number of a manual dispatch, or empty
// for a pass over recently updated pull requests. `now` is injectable so
// tests control the catch-up window.
module.exports = async function ({ github, context, core, requested = '', now = Date.now }) {
  const court = await loadCourt({ github, context, core });
  const { owner, repo } = context.repo;

  // The latest review by a flow participant (the author or a pool
  // member). Reviews from anybody else never move the court.
  function latestFlowReview(reviews, author) {
    for (let i = reviews.length - 1; i >= 0; i--) {
      const review = reviews[i];
      const login = review.user && review.user.login;
      if (!login || !courtMovingStates.includes((review.state || '').toLowerCase())) {
        continue;
      }
      if (court.inPool(login) || court.eq(login, author)) {
        return review;
      }
    }
    return null;
  }

  // Whether something decided the court at or after the review, so this
  // pass has nothing to correct. `holder` is the current assignee and
  // `target` the one the review moves the ball to.
  //
  // A review requested from a pool member after the review counts when
  // the review hands the ball to the author. That request would have
  // moved it on to the requested member, so the court is no longer the
  // one the review alone would leave. When the review hands the ball to
  // a pool member, a later request moves nothing and does not count. A
  // request that is merely pending does not count either. Code owners
  // listed one by one each get a request when the pull request opens,
  // and it stays pending until they review, so its presence says nothing
  // about the review.
  //
  // An assignee change counts, including the one an earlier pass made,
  // which keeps a maintainer who moves the ball back by hand from being
  // overridden. So does the pull request leaving draft.
  //
  // One assignee change is not a newer decision. A handler that was
  // triggered before the review can finish after it and assign `holder`,
  // which produces the state this pass corrects. Those changes are
  // ignored unless `target` commented after the review, since that
  // comment is then what moved the ball.
  async function courtDecidedSince(pr, review, holder, target) {
    const sinceMs = Date.parse(review.submitted_at);
    const isRecent = item => Date.parse(item.created_at) >= sinceMs;
    const events = (await github.paginate(github.rest.issues.listEvents, {
      owner, repo, issue_number: pr.number, per_page: 100,
    })).filter(isRecent);

    const requestsPoolMember = e => e.event === 'review_requested' &&
      e.requested_reviewer && court.inPool(e.requested_reviewer.login);
    if (court.eq(target, pr.user.login) && events.some(requestsPoolMember)) {
      return true;
    }

    const courtEvents = events.filter(e =>
      ['assigned', 'unassigned', 'ready_for_review'].includes(e.event));
    if (courtEvents.length === 0) {
      return false;
    }

    // On these events `assigner` is who made the change, while `actor`
    // repeats the assignee.
    const setsUpTransition = e =>
      e.assigner && court.isBot(e.assigner) && e.assignee && (
        (e.event === 'assigned' && court.eq(e.assignee.login, holder)) ||
        (e.event === 'unassigned' && court.eq(e.assignee.login, target)));
    if (!courtEvents.every(setsUpTransition)) {
      return true;
    }

    // `since` filters on the last update, so an edited older comment is
    // listed too and has to be left out.
    const comments = await github.paginate(github.rest.issues.listComments, {
      owner, repo, issue_number: pr.number, since: review.submitted_at, per_page: 100,
    });
    return comments.some(c =>
      isRecent(c) && c.user && court.eq(c.user.login, target));
  }

  // The transition apply.js would have applied for this review, or null
  // when the review moves no court. `to` is the assignee it moves the
  // ball to. `from` is the assignee the move depends on, and is absent
  // when the review moves the ball whoever holds it.
  async function transitionFor(pr, review, reviews) {
    const author = pr.user.login;
    const submitter = review.user.login;
    const state = review.state.toLowerCase();

    if (court.eq(submitter, author)) {
      // Self-reviews are always "commented" and mostly carry replies to
      // review threads. They hand the ball back to the pool member who
      // reviewed most recently, and only while the author holds it.
      if (state !== 'commented') {
        return null;
      }
      const reviewer = await court.lastPoolReviewer(pr, reviews);
      return reviewer === null ? null : { from: author, to: reviewer };
    }

    // A pool member reviewed. Approve assigns the reviewer (a maintainer
    // merges), otherwise the author owns it.
    return { to: state === 'approved' ? submitter : author };
  }

  // `reviewCutoff` is the oldest review submission this pass acts on, in
  // milliseconds. The pull request is fetched here because the listing
  // snapshot can be stale by the time its turn comes.
  async function reconcile(prNumber, reviewCutoff) {
    const { data: pr } = await github.rest.pulls.get({
      owner, repo, pull_number: prNumber,
    });
    const author = pr.user.login;
    if (court.isBot(pr.user)) {
      core.info(`PR #${pr.number} authored by bot ${author}, skipping.`);
      return;
    }
    if (pr.state !== 'open' || pr.draft) {
      core.info(`PR #${pr.number} is ${pr.draft ? 'a draft' : pr.state}, skipping.`);
      return;
    }

    // An ambiguous court is left alone, as in the handlers.
    const holder = court.courtHolder(pr);
    if (holder === null) {
      core.info(`PR #${pr.number} has no unambiguous ball holder, skipping.`);
      return;
    }

    const reviews = await github.paginate(github.rest.pulls.listReviews, {
      owner, repo, pull_number: pr.number, per_page: 100,
    });
    const review = latestFlowReview(reviews, author);
    if (review === null) {
      core.info(`PR #${pr.number} has no review from a flow participant, skipping.`);
      return;
    }
    if (Date.parse(review.submitted_at) < reviewCutoff) {
      core.info(`Latest review on PR #${pr.number} predates the catch-up window, skipping.`);
      return;
    }

    // A review on an older commit means a push came after it, and the
    // synchronize handler decided the court for that push. A review
    // started before a push and submitted after it is skipped too, which
    // leaves the ball with the maintainer.
    if (review.commit_id !== pr.head.sha) {
      core.info(`PR #${pr.number} was pushed to after its latest review, skipping.`);
      return;
    }

    const transition = await transitionFor(pr, review, reviews);
    if (transition === null) {
      core.info(`Latest review on PR #${pr.number} moves no court, skipping.`);
      return;
    }
    if (court.eq(holder, transition.to)) {
      core.info(`PR #${pr.number} is already assigned to ${holder}, skipping.`);
      return;
    }
    if (transition.from && !court.eq(holder, transition.from)) {
      core.info(`PR #${pr.number} is assigned to ${holder} rather than ${transition.from}, skipping.`);
      return;
    }
    if (await courtDecidedSince(pr, review, holder, transition.to)) {
      core.info(`PR #${pr.number} had its court decided after its latest review, skipping.`);
      return;
    }

    const state = review.state.toLowerCase();
    core.info(`On PR #${pr.number} the ${state} review by ${review.user.login} never moved the ball off ${holder}.`);
    await court.setCourt(pr, transition.to);
  }

  // A dispatch names one pull request and skips the window.
  requested = requested.trim();
  if (requested !== '') {
    const prNumber = Number(requested);
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      core.setFailed(`Requested pull request number "${requested}" is not a positive integer.`);
      return;
    }
    await reconcile(prNumber, anyReviewAge);
    return;
  }

  // A scheduled pass looks at pull requests updated inside the window.
  // The listing is newest first, so the first page that reaches past the
  // window ends it. A failure on one pull request is reported at the end
  // so it does not stop the others.
  const cutoff = now() - catchUpWindowMs;
  const failed = [];
  for await (const page of github.paginate.iterator(github.rest.pulls.list, {
    owner, repo, state: 'open', sort: 'updated', direction: 'desc', per_page: 100,
  })) {
    const recent = page.data.filter(pr => Date.parse(pr.updated_at) >= cutoff);
    for (const pr of recent) {
      try {
        await reconcile(pr.number, cutoff);
      } catch (e) {
        core.warning(`Could not reconcile PR #${pr.number}, ${e.message}`);
        failed.push(pr.number);
      }
    }
    if (recent.length < page.data.length) {
      break;
    }
  }
  if (failed.length > 0) {
    core.setFailed(`Could not reconcile ${failed.length} pull request(s).`);
  }
};
