import pytest
from django.db import connection
from django.test.utils import CaptureQueriesContext

from access.models import Customer
from referrals.models import Invitation, InvitationLink
from referrals.services import attribute_invitation


@pytest.mark.django_db
def test_already_attributed_customer_returns_existing_attribution_without_loading_graph():
    inviter = Customer.objects.create(telegram_id=975201)
    invited = Customer.objects.create(telegram_id=975202)
    replacement_inviter = Customer.objects.create(telegram_id=975203)
    InvitationLink.objects.create(
        customer=replacement_inviter, token="replacement-link-975203"
    )
    existing = Invitation.objects.create(inviter=inviter, invited=invited)

    with CaptureQueriesContext(connection) as queries:
        result = attribute_invitation("replacement-link-975203", invited)

    assert result == existing
    invitation_queries = [
        query["sql"]
        for query in queries
        if '"referrals_invitation"' in query["sql"].lower()
    ]
    assert len(invitation_queries) == 1
