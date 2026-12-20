# SES for account emails (verification, password reset, invitations) and email campaigns.
#
# - Domain identity with Easy DKIM (2048-bit) and a custom MAIL FROM domain, so SPF and DKIM both
#   align with the From domain for DMARC.
# - A configuration set that is the identity's default: bounces and complaints go to the account's
#   suppression list (SES then refuses to send to those addresses again), and bounce, complaint,
#   reject and delay events are published to an SNS topic for alerts (Phase 7).
# - TLS is required for delivery: SES does not send these messages to a server without TLS.
# - Production access (leaving the SES sandbox) is a request to AWS, not a Terraform resource:
#   docs/TERRAFORM.md, "SES production access".

resource "aws_sesv2_configuration_set" "this" {
  configuration_set_name = var.name

  delivery_options {
    tls_policy = "REQUIRE"
  }
  reputation_options {
    reputation_metrics_enabled = true
  }
  sending_options {
    sending_enabled = true
  }
  suppression_options {
    suppressed_reasons = ["BOUNCE", "COMPLAINT"]
  }
}

# Account-wide: identities without this configuration set (for example a clinic's own sender
# domain, verified later) are covered too.
resource "aws_sesv2_account_suppression_attributes" "this" {
  suppressed_reasons = ["BOUNCE", "COMPLAINT"]
}

resource "aws_sesv2_email_identity" "domain" {
  email_identity         = var.domain
  configuration_set_name = aws_sesv2_configuration_set.this.configuration_set_name

  dkim_signing_attributes {
    next_signing_key_length = "RSA_2048_BIT"
  }
}

resource "aws_route53_record" "dkim" {
  count   = 3
  zone_id = var.zone_id
  name    = "${aws_sesv2_email_identity.domain.dkim_signing_attributes[0].tokens[count.index]}._domainkey.${var.domain}"
  type    = "CNAME"
  ttl     = 1800
  records = ["${aws_sesv2_email_identity.domain.dkim_signing_attributes[0].tokens[count.index]}.dkim.amazonses.com"]
}

resource "aws_sesv2_email_identity_mail_from_attributes" "domain" {
  email_identity         = aws_sesv2_email_identity.domain.email_identity
  mail_from_domain       = "${var.mail_from_subdomain}.${var.domain}"
  behavior_on_mx_failure = "USE_DEFAULT_VALUE"
}

resource "aws_route53_record" "mail_from_mx" {
  zone_id = var.zone_id
  name    = "${var.mail_from_subdomain}.${var.domain}"
  type    = "MX"
  ttl     = 1800
  records = ["10 feedback-smtp.${var.region}.amazonses.com"]
}

resource "aws_route53_record" "mail_from_spf" {
  zone_id = var.zone_id
  name    = "${var.mail_from_subdomain}.${var.domain}"
  type    = "TXT"
  ttl     = 1800
  records = ["v=spf1 include:amazonses.com -all"]
}

# DMARC lives at the domain level and may already exist (another mail provider): opt in.
resource "aws_route53_record" "dmarc" {
  count   = var.manage_dmarc ? 1 : 0
  zone_id = var.zone_id
  name    = "_dmarc.${var.domain}"
  type    = "TXT"
  ttl     = 1800
  records = [join("; ", compact([
    "v=DMARC1",
    "p=${var.dmarc_policy}",
    var.dmarc_report_email == "" ? "" : "rua=mailto:${var.dmarc_report_email}",
    "adkim=r",
    "aspf=r",
  ]))]
}

# ---- Delivery events ----
# Not encrypted with KMS: SES cannot publish to a topic encrypted with the AWS-managed SNS key, and a
# customer-managed key is not worth it for event metadata at this size (docs/TERRAFORM.md, risks).

resource "aws_sns_topic" "events" {
  name = "${var.name}-ses-events"
}

data "aws_caller_identity" "current" {}

data "aws_iam_policy_document" "events" {
  statement {
    sid       = "SesPublish"
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.events.arn]
    principals {
      type        = "Service"
      identifiers = ["ses.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
  }
}

resource "aws_sns_topic_policy" "events" {
  arn    = aws_sns_topic.events.arn
  policy = data.aws_iam_policy_document.events.json
}

resource "aws_sesv2_configuration_set_event_destination" "sns" {
  configuration_set_name = aws_sesv2_configuration_set.this.configuration_set_name
  event_destination_name = "bounces-and-complaints"
  event_destination {
    enabled              = true
    matching_event_types = ["BOUNCE", "COMPLAINT", "REJECT", "DELIVERY_DELAY", "RENDERING_FAILURE"]
    sns_destination {
      topic_arn = aws_sns_topic.events.arn
    }
  }
  depends_on = [aws_sns_topic_policy.events]
}

# Confirmation link arrives by email; the subscription stays "pending" until it is clicked.
resource "aws_sns_topic_subscription" "events_email" {
  count     = var.notification_email == "" ? 0 : 1
  topic_arn = aws_sns_topic.events.arn
  protocol  = "email"
  endpoint  = var.notification_email
}
