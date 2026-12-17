module recovery {
  // One durable capture. Start a new attempt only after the previous drain releases it.
  type Drain = {
    phase: str,
    aborted: bool,
    followUp: bool,
    queued: bool,
    accepted: bool,
    acknowledged: bool
  }
  var drain: Drain

  action init = drain' = {
    phase: "idle",
    aborted: false,
    followUp: false,
    queued: true,
    accepted: false,
    acknowledged: false
  }

  action begin = all {
    drain.phase == "idle" and drain.queued,
    drain' = drain.with("phase", "reading")
  }

  action abort = all {
    drain.phase != "idle" and not(drain.aborted),
    drain' = drain.with("aborted", true)
  }

  action triggerFollowUp = all {
    drain.aborted,
    drain' = drain.with("followUp", true)
  }

  action finishAbortedRead = all {
    drain.phase == "reading" and drain.aborted,
    drain' = drain
      .with("phase", if (drain.followUp) "reading" else "idle")
      .with("aborted", false)
      .with("followUp", false)
  }

  action startPost = all {
    drain.phase == "reading" and not(drain.aborted),
    drain' = drain.with("phase", "posting")
  }

  // An abort can land after POST starts. The ongoing request can still succeed.
  action acceptPost = all {
    drain.phase == "posting",
    drain' = drain.with("phase", "reporting").with("accepted", true)
  }

  action loseAcknowledgement = all {
    drain.phase == "reporting",
    drain' = drain
      .with("phase", if (drain.followUp) "reading" else "idle")
      .with("aborted", false)
      .with("followUp", false)
  }

  action recordAcknowledgement = all {
    drain.phase == "reporting",
    drain' = drain
      .with("phase", "idle")
      .with("queued", false)
      .with("acknowledged", true)
      .with("aborted", false)
      .with("followUp", false)
  }

  action step = any {
    begin,
    abort,
    triggerFollowUp,
    finishAbortedRead,
    startPost,
    acceptPost,
    loseAcknowledgement,
    recordAcknowledgement,
    drain' = drain
  }

  val recoveryInvariant = and {
    drain.queued == not(drain.acknowledged),
    drain.acknowledged implies drain.accepted,
    drain.followUp implies drain.aborted
  }

  run abortBeforeSendTest =
    init.then(begin).then(abort).then(triggerFollowUp)
      .then(finishAbortedRead).expect(drain.queued and not(drain.accepted))
      .then(startPost).then(acceptPost).then(recordAcknowledgement)
      .expect(drain.acknowledged and not(drain.queued))

  run lostAcknowledgementTest =
    init.then(begin).then(startPost).then(acceptPost).then(loseAcknowledgement)
      .expect(drain.queued and drain.accepted and not(drain.acknowledged))
      .then(begin).then(startPost).then(acceptPost).then(recordAcknowledgement)
      .expect(drain.acknowledged and not(drain.queued))
}
