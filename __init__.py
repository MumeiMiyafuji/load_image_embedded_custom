from base64 import b64decode
from io import BytesIO
from pathlib import Path
from uuid import uuid4

import numpy as np
import torch
from aiohttp import web
from PIL import Image, ImageOps

import folder_paths
from server import PromptServer


def open_data_url(data):
    _, _, encoded = data.partition(",")
    return Image.open(BytesIO(b64decode(encoded, validate=True)))


def decode_image(image_data, mask_data):
    if not image_data:
        raise ValueError("Choose an image in Load Image (Embedded).")

    with open_data_url(image_data) as source:
        if getattr(source, "is_animated", False):
            raise ValueError("Load Image (Embedded) accepts a single still image.")
        image = ImageOps.exif_transpose(source)

    if image.mode == "I":
        image = image.point(lambda value: value / 255)
    image = image.convert("RGBA")

    if mask_data:
        with open_data_url(mask_data) as mask:
            image.putalpha(mask.getchannel("A"))

    return image


class LoadEmbeddedImage:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image_data": ("LOAD_EMBEDDED_IMAGE_DATA",),
                "mask_data": ("LOAD_EMBEDDED_IMAGE_DATA",),
            }
        }

    RETURN_TYPES = ("IMAGE", "MASK")
    FUNCTION = "load_image"
    CATEGORY = "image"

    def load_image(self, image_data, mask_data):
        image = decode_image(image_data, mask_data)
        rgb = torch.from_numpy(np.asarray(image.convert("RGB"), dtype=np.float32) / 255.0)
        alpha = torch.from_numpy(np.asarray(image.getchannel("A"), dtype=np.float32) / 255.0)
        return (rgb.unsqueeze(0), (1.0 - alpha).unsqueeze(0))


async def decode_request(request):
    data = await request.json()
    try:
        return decode_image(data["image_data"], data["mask_data"])
    except (OSError, ValueError) as error:
        raise web.HTTPBadRequest(text=str(error)) from error


@PromptServer.instance.routes.post("/load_embedded_image/preview")
async def preview_image(request):
    image = await decode_request(request)
    png = BytesIO()
    image.save(png, format="PNG")
    return web.Response(body=png.getvalue(), content_type="image/png")


@PromptServer.instance.routes.post("/load_embedded_image/stage")
async def stage_image(request):
    image = await decode_request(request)
    subfolder = f"load_embedded_image/{uuid4().hex}"
    directory = Path(folder_paths.get_temp_directory(), subfolder)
    directory.mkdir(parents=True)
    filename = "image.png"
    image.save(directory / filename)
    return web.json_response({"filename": filename, "subfolder": subfolder, "type": "temp"})


NODE_CLASS_MAPPINGS = {"LoadEmbeddedImage": LoadEmbeddedImage}
NODE_DISPLAY_NAME_MAPPINGS = {"LoadEmbeddedImage": "Load Image (Embedded)"}
WEB_DIRECTORY = "./web"
