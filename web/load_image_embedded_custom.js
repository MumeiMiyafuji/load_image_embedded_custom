import { app, ComfyApp } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const NODE_TYPE = "LoadEmbeddedImage";
const embeddedClipspace = new WeakMap();
const imageImports = new WeakMap();
let activeEdit;

function showError(error) {
    app.ui.dialog.show(document.createTextNode(`Load Image (Embedded): ${error.message}`));
}

function readDataUrl(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
    });
}

async function loadPreview(data) {
    if (!data.startsWith("data:")) throw new Error("The workflow image is not an embedded data URL.");
    const image = new Image();
    image.src = data;
    await image.decode();
    return image;
}

function showPreview(node, image) {
    node.imgs = [image];
    node.imageIndex = 0;
    node.setSizeForImage();
    node.setDirtyCanvas(true, true);
}

function getEmbeddedData(node) {
    const [image, mask, filename] = node.widgets;
    return { image_data: image.value, mask_data: mask.value, image_name: filename.value };
}

function matchesEmbeddedData(node, data) {
    const current = getEmbeddedData(node);
    return app.graph.getNodeById(node.id) === node &&
        current.image_data === data.image_data &&
        current.mask_data === data.mask_data &&
        current.image_name === data.image_name;
}

async function requestImage(action, { image_data, mask_data }) {
    const response = await api.fetchApi(`/load_embedded_image/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ image_data, mask_data }),
    });
    if (!response.ok) throw new Error(await response.text());
    return response;
}

function viewUrl(reference) {
    return api.apiURL(`/view?${new URLSearchParams(reference)}`);
}

async function readImageUrl(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Could not read the image (${response.status}).`);
    return readDataUrl(await response.blob());
}

async function loadEmbeddedPreview(data) {
    if (!data.mask_data) return loadPreview(data.image_data);
    const response = await requestImage("preview", data);
    return loadPreview(await readDataUrl(await response.blob()));
}

async function importImage(node, read) {
    const operation = {};
    imageImports.set(node, operation);
    try {
        const data = await read();
        const preview = await loadEmbeddedPreview(data);
        if (imageImports.get(node) !== operation || app.graph.getNodeById(node.id) !== node) return;
        const [image, mask, filename] = node.widgets;
        image.value = data.image_data;
        mask.value = data.mask_data;
        filename.value = data.image_name || "Unknown filename";
        showPreview(node, preview);
        node.graph.change();
    } catch (error) {
        showError(error);
    }
}

async function copyToClipspace(node) {
    const previous = ComfyApp.clipspace;
    const data = getEmbeddedData(node);
    try {
        const response = await requestImage("stage", data);
        const reference = await response.json();
        if (activeEdit || ComfyApp.clipspace_return_node || ComfyApp.clipspace !== previous) {
            throw new Error("Clipspace changed while copying the image. Copy it again.");
        }
        const image = new Image();
        image.src = viewUrl(reference);
        ComfyApp.copyToClipspace({ imgs: [image], images: [reference] });
        embeddedClipspace.set(ComfyApp.clipspace, { data, reference });
    } catch (error) {
        showError(error);
    }
}

function pasteFromClipspace(node) {
    const clipspace = ComfyApp.clipspace;
    const index = clipspace.selectedIndex;
    const reference = clipspace.images?.[index];
    const copied = embeddedClipspace.get(clipspace);
    return importImage(node, async () => {
        if (copied && reference?.filename === copied.reference.filename) return copied.data;

        const source = reference ? viewUrl(reference) : clipspace.imgs?.[index]?.src;
        if (!source) throw new Error("Clipspace does not contain an image to paste.");
        const url = new URL(source, location.href);
        url.searchParams.delete("preview");
        url.searchParams.delete("channel");
        const filename = url.searchParams.get("filename")?.replace(/ \[(?:input|output|temp)\]$/, "");
        return { image_data: await readImageUrl(url), mask_data: "", image_name: copied?.data.image_name || filename };
    });
}

async function openMaskEditor(node) {
    if (activeEdit || ComfyApp.clipspace_return_node) {
        showError(new Error("Finish the current Mask Editor session first."));
        return;
    }

    const data = getEmbeddedData(node);
    const edit = { node, data, returnTarget: {}, keys: new AbortController() };
    activeEdit = edit;
    try {
        const response = await requestImage("stage", data);
        edit.source = await response.json();
        if (ComfyApp.clipspace_return_node) {
            throw new Error("Close the current Mask Editor before opening another image.");
        }
        if (!matchesEmbeddedData(node, data)) {
            throw new Error("The node changed while the Mask Editor was loading. Open it again.");
        }

        const source = new Image();
        source.src = viewUrl(edit.source);
        edit.previousClipspace = ComfyApp.clipspace;
        // The native paste target enables "Save to node" without replacing the embedded preview.
        ComfyApp.copyToClipspace({ imgs: [source], images: [edit.source] });
        ComfyApp.clipspace_return_node = edit.returnTarget;
        ComfyApp.open_maskeditor();

        const canvas = document.getElementById("maskCanvas");
        const buttons = Array.from(canvas.parentElement.querySelectorAll("button"));
        const save = buttons.find(button => button.innerText === "Save to node");
        edit.cancel = buttons.find(button => button.innerText === "Cancel");
        save.disabled = true;
        edit.cancel.disabled = true;
        edit.ready = new MutationObserver(() => {
            save.disabled = false;
            edit.cancel.disabled = false;
            edit.ready.disconnect();
        });
        edit.ready.observe(canvas, { attributeFilter: ["width"] });

        // Use the native button path so Enter also removes the editor's key listener on save.
        document.addEventListener("keydown", event => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            event.stopImmediatePropagation();
            save.click();
        }, { capture: true, signal: edit.keys.signal });
    } catch (error) {
        endEdit(edit);
        showError(error);
    }
}

function endEdit(edit) {
    edit.keys.abort();
    edit.ready?.disconnect();
    if (edit.cancel) edit.cancel.disabled = false;
    if (ComfyApp.clipspace_return_node === edit.returnTarget) {
        ComfyApp.clipspace_return_node = null;
        ComfyApp.clipspace = edit.previousClipspace;
        if (ComfyApp.clipspace) ComfyApp.clipspace_invalidate_handler?.();
    }
    activeEdit = null;
}

app.registerExtension({
    name: NODE_TYPE,
    getCustomWidgets() {
        return {
            LOAD_EMBEDDED_IMAGE_DATA(node, name) {
                const widget = node.addCustomWidget({
                    type: "hidden",
                    name,
                    value: "",
                    computeSize: () => [0, -4],
                });
                return { widget };
            },
        };
    },

    init() {
        const isImageNode = ComfyApp.isImageNode;
        ComfyApp.isImageNode = function (node) {
            return node?.comfyClass === NODE_TYPE || isImageNode.call(this, node);
        };

        const fetchApi = api.fetchApi;
        api.fetchApi = async function (route, options) {
            if (route !== "/upload/mask") return fetchApi.call(this, route, options);

            const clipspace = ComfyApp.clipspace;
            const edit = activeEdit?.returnTarget === ComfyApp.clipspace_return_node ? activeEdit : null;
            const reference = edit?.source ?? embeddedClipspace.get(clipspace)?.reference;
            if (!reference) return fetchApi.call(this, route, options);

            const form = options.body;
            const original = JSON.parse(form.get("original_ref"));
            if (original?.type !== "temp" || original.subfolder !== reference.subfolder) {
                return fetchApi.call(this, route, options);
            }

            // The editor uses this same object to build its preview URL after the upload.
            const result = clipspace.images[0];
            result.type = reference.type;
            result.subfolder = reference.subfolder;
            form.set("type", result.type);
            form.set("subfolder", result.subfolder);
            if (edit) edit.cancel.disabled = true;

            try {
                const response = await fetchApi.call(this, route, options);
                if (!response.ok) throw new Error(await response.text());
                const saved = await response.json();
                result.filename = saved.name;

                if (edit) {
                    const maskData = await readDataUrl(form.get("image"));
                    const preview = await loadPreview(await readImageUrl(viewUrl(result)));
                    if (!matchesEmbeddedData(edit.node, edit.data)) {
                        throw new Error("The node changed during mask editing. Reopen it to edit the current image.");
                    }
                    edit.node.widgets[1].value = maskData;
                    showPreview(edit.node, preview);
                    app.graph.change();
                }
                return response;
            } catch (error) {
                Object.assign(result, original);
                showError(error);
                throw error;
            }
        };

        const onClosed = ComfyApp.onClipspaceEditorClosed;
        ComfyApp.onClipspaceEditorClosed = function () {
            const edit = activeEdit;
            if (edit && this.clipspace_return_node === edit.returnTarget) endEdit(edit);
            onClosed.call(this);
        };
    },

    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE_TYPE) return;

        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            onNodeCreated?.call(this);
            const width = this.size[0];
            this.addCustomWidget({
                type: "label",
                name: "image_name",
                value: "",
                options: { serialize: false },
                draw(ctx, node, width, y, height) {
                    ctx.fillStyle = LiteGraph.WIDGET_TEXT_COLOR;
                    ctx.fillText(this.value || "No image loaded", 15, y + height * 0.7, width - 30);
                },
            });
            const upload = this.addWidget("button", "upload", null, () => {
                const picker = document.createElement("input");
                picker.type = "file";
                picker.accept = "image/*";
                picker.onchange = () => this.pasteFile(picker.files[0]);
                picker.click();
            }, { serialize: false });
            upload.label = "choose file to upload";
            this.setSize([width, this.size[1]]);
            this.imageOffset = this.computeSize()[1];
        };

        nodeType.prototype.pasteFile = function (file) {
            return importImage(this, async () => ({
                image_data: await readDataUrl(file),
                mask_data: "",
                image_name: file.name,
            }));
        };

        nodeType.prototype.onDragOver = function (event) {
            return Array.from(event.dataTransfer.items).some(item => item.kind === "file");
        };

        nodeType.prototype.onDragDrop = async function (event) {
            const file = Array.from(event.dataTransfer.files).find(file => file.type.startsWith("image/"));
            if (!file) return false;
            await this.pasteFile(file);
            return true;
        };

        const onConfigure = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function (info) {
            onConfigure?.call(this, info);
            const data = getEmbeddedData(this);
            this.imgs = null;
            if (data.image_data) {
                loadEmbeddedPreview(data).then(preview => {
                    if (matchesEmbeddedData(this, data)) showPreview(this, preview);
                }, showError);
            }
        };

        const getMenuOptions = nodeType.prototype.getExtraMenuOptions;
        nodeType.prototype.getExtraMenuOptions = function (canvas, options) {
            getMenuOptions.call(this, canvas, options);
            const copy = options.find(option => option?.content === "Copy (Clipspace)");
            const paste = options.find(option => option?.content === "Paste (Clipspace)");
            const editor = options.find(option => option?.content === "Open in MaskEditor");
            const empty = !this.widgets[0].value;
            if (copy) {
                copy.disabled = empty;
                copy.callback = () => copyToClipspace(this);
            }
            if (paste) paste.callback = () => pasteFromClipspace(this);
            if (editor) {
                editor.disabled = empty;
                editor.callback = () => openMaskEditor(this);
            }
        };
    },
});
