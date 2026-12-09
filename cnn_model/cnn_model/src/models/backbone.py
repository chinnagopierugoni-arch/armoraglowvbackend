import torch.nn as nn
from torchvision import models


class CNNBackbone(nn.Module):
    """
    Shared CNN feature extractor
    """

    def __init__(
        self,
        pretrained=True,
        freeze=True,
        unfreeze_top_blocks=0,
    ):

        super().__init__()

        model = models.resnet50(
            weights=(
                models.ResNet50_Weights.DEFAULT
                if pretrained
                else None
            )
        )


        self.features = nn.Sequential(
            *list(model.children())[:-1]
        )


        # Freeze ResNet50 feature extractor, optionally leaving upper blocks trainable
        if freeze:
            for param in self.features.parameters():
                param.requires_grad = False

            # ResNet50 sequential indices: 6=layer3, 7=layer4
            if unfreeze_top_blocks >= 1:
                for param in self.features[7].parameters():
                    param.requires_grad = True
            if unfreeze_top_blocks >= 2:
                for param in self.features[6].parameters():
                    param.requires_grad = True


        self.output_features = 2048


    def forward(self, x):

        x = self.features(x)

        x = x.view(
            x.size(0),
            -1
        )

        return x