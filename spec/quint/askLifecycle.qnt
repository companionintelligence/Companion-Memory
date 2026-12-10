// Ask lifecycle from askStatus.ts.
module askLifecycle {
  type Status = Sent | Delivered | UnderReview | Answering | Answered | Declined | Expired
  var status: Status
  var answered: bool
  var declined: bool
  var closed: bool

  action init = all { status' = Sent, answered' = false, declined' = false, closed' = false }
  action deliver = all { status == Sent, status' = Delivered, answered' = answered, declined' = declined, closed' = closed }
  action review = all { status == Delivered, status' = UnderReview, answered' = answered, declined' = declined, closed' = closed }
  action startAnswer = all {
    status == Delivered or status == UnderReview,
    status' = Answering, answered' = answered, declined' = declined, closed' = closed,
  }
  action decline = all {
    status == Delivered or status == UnderReview,
    status' = Declined, answered' = answered, declined' = true, closed' = true,
  }
  action answer = all { status == Answering, status' = Answered, answered' = true, declined' = declined, closed' = true }
  action expire = all {
    status == Delivered or status == UnderReview or status == Answering,
    status' = Expired, answered' = answered, declined' = declined, closed' = true,
  }
  action idle = all { closed, status' = status, answered' = answered, declined' = declined, closed' = closed }
  action step = any { deliver, review, startAnswer, decline, answer, expire, idle }

  invariant notBoth = not(answered and declined)
  invariant answeredMeansAnswered = answered implies status == Answered
  invariant closedMeansTerminal = closed implies (status == Answered or status == Declined or status == Expired)
}
