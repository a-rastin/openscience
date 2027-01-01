from orders.models import TitleEditPrompt
from revisions.models import RevisionPrompt
from wallet.models import WalletRedemptionPrompt, WalletTopUpPrompt

PROMPT_MODELS = (
    RevisionPrompt,
    TitleEditPrompt,
    WalletRedemptionPrompt,
    WalletTopUpPrompt,
)


def clear_conversation_prompts(customer):
    for model in PROMPT_MODELS:
        model.objects.filter(customer=customer).delete()
