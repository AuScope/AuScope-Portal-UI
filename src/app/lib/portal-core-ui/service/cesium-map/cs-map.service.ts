import { Injectable, inject } from '@angular/core';
import { BehaviorSubject, Subject } from 'rxjs';
import * as turf from '@turf/turf';
import { LayerModel } from '../../model/data/layer.model';
import { ManageStateService } from '../permanentlink/manage-state.service';
import { CsCSWService } from '../wcsw/cs-csw.service';
import { CsMapObject } from './cs-map-object';
import { CsWMSService } from '../wms/cs-wms.service';
import { CsWMTSService } from '../wmts/cs-wmts.service';
import { ResourceType } from '../../utility/constants.service';
import { CsIrisService } from '../kml/cs-iris.service';
import { CsKMLService } from '../kml/cs-kml.service';
import { CsVMFService } from '../vmf/cs-vmf.service';
import { MapsManagerService, RectangleEditorObservable, EventRegistrationInput, CesiumEvent, EventResult } from '@auscope/angular-cesium';
import {
  Entity, ProviderViewModel, buildModuleUrl, OpenStreetMapImageryProvider, BingMapsStyle,
  ArcGisMapServerImageryProvider, Cartesian2, WebMercatorProjection, SplitDirection,
  Rectangle
} from 'cesium';
import { UtilitiesService } from '../../utility/utilities.service';
import { UILayerModelService } from '../../../../services/ui/uilayer-model.service';
import { ImageryLayerCollection } from 'cesium';
import { CsGeoJsonService } from '../geojson/cs-geojson.service';
import * as Cesium from 'cesium';

/**
 * Wrapper class to provide all things related to the drawing of polygons and bounding boxes in CesiumJS
 */
@Injectable()
export class CsMapService {
  private csWMSService = inject(CsWMSService);
  private csWMTSService = inject(CsWMTSService);
  private csMapObject = inject(CsMapObject);
  private manageStateService = inject(ManageStateService);
  private csCSWService = inject(CsCSWService);
  private csIrisService = inject(CsIrisService);
  private csKMLService = inject(CsKMLService);
  private mapsManagerService = inject(MapsManagerService);
  private csVMFService = inject(CsVMFService);
  private csGeoJsonService = inject(CsGeoJsonService);
  private uiLayerModelService =inject(UILayerModelService);
  private env = inject<any>('env' as any);
  private conf = inject<any>('conf' as any);


  // VT: a storage to keep track of the layers that have been added to the map. This is use to handle click events.
  private layerModelList: Array<LayerModel> = new Array<LayerModel>();
  private addLayerSubject: Subject<LayerModel>;

  private clickedLayerListBS = new BehaviorSubject<any>({});
  // Cesium map
  private map: any;

  // If the split map pane is visible or not
  private splitMapShown = false;

  constructor() {
    this.csMapObject.registerClickHandler(this.mapClickHandler.bind(this));
    this.addLayerSubject = new Subject<LayerModel>();
  }

  public init() {
    this.map = this.mapsManagerService.getMap();
    const eventRegistration: EventRegistrationInput = {
      event: CesiumEvent.LEFT_CLICK
    };
    const map = this.mapsManagerService.getMap();
    if (!map) {
      throw new Error('Could not retrieve map');
    }
    const mapEventManager = map.getMapEventsManager();
    mapEventManager.register(eventRegistration).subscribe((result) => {
      this.mapClickHandler(result);
    });
    // Initialize basemap error handling
    this.initializeBasemapLayers();
  }

  /**
   * Fetches Cesium 'Viewer'
   */
  public getViewer() {
    const map = this.mapsManagerService.getMap();
    if (!map) {
      throw new Error('Could not retrieve map');
    }
    return map.getCesiumViewer();
  }

  /**
   * get a observable subject that triggers an event whenever a map is clicked on
   * @returns the observable subject that returns the list of map layers that was clicked on in the format {clickedFeatureList,
   *         clickedLayerList, pixel,clickCoord}
   */
  public getClickedLayerListBS(): BehaviorSubject<any> {
    return this.clickedLayerListBS;
  }

  /**
   * Pick all Entities at the given position
   * @param windowPosition window position of mouse click event
   * @returns an Array of Cesium.Entity objects at specified position
   */
  public pickEntities(windowPosition: Cartesian2): Entity[] {
    const pickedPrimitives = this.getViewer().scene.drillPick(windowPosition);
    const result = [];
    for (const pick of pickedPrimitives) {
      if (pick.id) {
        result.push(pick.id);
      }
    }
    return result;
  }

  /**
   * Gets called when a map click event is recognised
   * @param pixel coordinates of clicked on pixel (units: pixels)
   */
  public mapClickHandler(eventResult: EventResult) {
    try {
      // Filter out drag event
      if (!eventResult.movement ||
        Math.abs(eventResult.movement.startPosition.x - eventResult.movement.endPosition.x) > 2 ||
        Math.abs(eventResult.movement.startPosition.y - eventResult.movement.endPosition.y) > 2) {
        return;
      }
      const pixel = eventResult.movement.startPosition;
      if (!pixel || !pixel.x || !pixel.y) {
        return;
      }
      const mousePosition = new Cartesian2(pixel.x, pixel.y);
      const viewer = this.map.getCesiumViewer();
      const ellipsoid = viewer.scene.globe.ellipsoid;
      const cartesian = viewer.camera.pickEllipsoid(mousePosition, ellipsoid);
      const cartographic = ellipsoid.cartesianToCartographic(cartesian);
      const lon = Cesium.Math.toDegrees(cartographic.longitude);
      const lat = Cesium.Math.toDegrees(cartographic.latitude);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
        return;
      }
      const lonRounded = Math.round(lon * 1e5) / 1e5;
      const latRounded = Math.round(lat * 1e5) / 1e5;

      const clickCoord = new WebMercatorProjection().project(cartographic);
      // Create a GeoJSON point
      const clickPoint = turf.point([lonRounded, latRounded]);
      // Compile a list of clicked on layers
      const clickedLayerList: LayerModel[] = [];

      // tslint:disable-next-line:forin
      for (const layerModel of this.layerModelList) {
        if (!UtilitiesService.layerContainsResourceType(layerModel, ResourceType.WMS) &&
          !UtilitiesService.layerContainsResourceType(layerModel, ResourceType.WWW) &&
          !UtilitiesService.layerContainsBboxGeographicElement(layerModel)) {
          continue;
        }
        const cswRecords = layerModel.cswRecords;
        layerModel.clickCSWRecordsIndex = [];
        for (let i = 0; i < cswRecords.length; i++) {
          let bboxes = [];
          // Look for 'geographicElements' in 'onlineResource's
          if (cswRecords[i].onlineResources.length > 0 &&
            cswRecords[i].onlineResources[0].hasOwnProperty('geographicElements') &&
            cswRecords[i].onlineResources[0].geographicElements.length > 0) {
            // Only take the first one, assuming all the onlineresoures have the same bbox
            bboxes = cswRecords[i].onlineResources[0].geographicElements;
            // Look for 'geographicElements' in the cswRecord
          } else if (cswRecords[i].hasOwnProperty('geographicElements') && cswRecords[i].geographicElements.length > 0) {
            bboxes = cswRecords[i].geographicElements;
          }
          if (!bboxes || bboxes.length == 0) {
            console.error("Cannot process map click: geographic elements missing from layer metadata - " + cswRecords[i].name);
            continue;
          }

          // 'margin' is used to expand the bbox slightly to make it easy to select features on the boundary
          const margin = 0.05;
          for (const bbox of bboxes) {
            const poly = turf.bboxPolygon([bbox.westBoundLongitude - margin, bbox.southBoundLatitude - margin,
            bbox.eastBoundLongitude + margin, bbox.northBoundLatitude + margin]);
            if (turf.booleanPointInPolygon(clickPoint, poly)) {
              // Add to list of clicked layers
              layerModel.clickPixel = [pixel.x, pixel.y];
              layerModel.clickCoord = [lon, lat];
              layerModel.clickCSWRecordsIndex.push(i);
              break;
            }
          }
        }
        if (layerModel.clickCSWRecordsIndex.length > 0) {
          clickedLayerList.push(layerModel);
        }
      }

      // Compile a list of clicked on entities
      const clickedEntityList: any[] = [];
      const pickedEntities: any[] = this.pickEntities(mousePosition);
      for (const entity of pickedEntities) {
        // TODO: Filter out polygon filter?
        clickedEntityList.push(entity);
      }
      if (clickedEntityList.length || clickedLayerList.length) {
        this.clickedLayerListBS.next({
          clickedEntityList,
          clickedLayerList,
          pixel,
          clickCoord
        });
      }
    } catch (error) {
      throw error;
    }
  }

  /**
   * Check if a layer is supported to be added to the map
   * @param layer layer to be added to map
   * @returns true if layer is supported, false otherwise
   */
  public isMapSupportedLayer(layer: LayerModel): boolean {
    if (this.conf.cswrenderer && this.conf.cswrenderer.includes(layer.id)) {
      return true;
    }
    for (const resourceType of UtilitiesService.getSupportedOnlineResourceTypes()) {
      if (UtilitiesService.layerContainsResourceType(layer, resourceType)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Updates this service's layer models with new filter values so they can be displayed
   *
   * @param layerId id string of layer
   * @param optionalFilters list of optional filters to be enabled
   */
  public updateFilterDisplay(layerId: string, optionalFilters: any) {
    const layer = this.getLayerModel(layerId);
    if (layer?.filterCollection) {
      // Optional filters
      for (const layerFilt of layer.filterCollection.optionalFilters) {
        for (const optFilt of optionalFilters) {
          if (layerFilt.label === optFilt.label) {
            // Set value of filter
            layerFilt.value = optFilt.value;
            // Set 'added' to 'true' so that this filter is displayed in filter panel component
            layerFilt.added = true;
          }
        }
      }
    }
  }

  /**
   * Add a layer to the map. Calls other 'addLayer' functions according to the resource type
   * e.g. WMS, CSW, KML ...
   *
   * @param layer the layer to add to the map
   * @return true if no problems are encountered adding layer. Note that this will only return false if
   *         there are issues with adding CSW records
   */
  public addLayer(layer: LayerModel, param: any): boolean {
    layer.initialLoad = true;
    // initiate csLayers to prevent undefined errors
    if (!layer.csLayers) {
      layer.csLayers = [];
    }
    const uiLayerModel = this.uiLayerModelService.getUILayerModel(layer.id);
    if (uiLayerModel) {
      param['_opacity'] = uiLayerModel.opacity / 100.0;
    }
    const existingLayerIndex = this.layerModelList.findIndex(existingLayer => existingLayer.id === layer.id);
    if (existingLayerIndex !== -1 && UtilitiesService.layerContainsResourceType(layer, ResourceType.WMS)) {
      const existingLayer = this.layerModelList[existingLayerIndex];
      const imageryIndices = existingLayer.csLayers
        .map(csLayer => this.mapsManagerService.getMap()?.getCesiumViewer().imageryLayers.indexOf(csLayer))
        .filter(index => index !== undefined && index >= 0);
      if (imageryIndices.length > 0) {
        param['_imageryIndex'] = Math.min(...imageryIndices);
        param['_imageryIndexCursor'] = param['_imageryIndex'];
      }
    }

    // Remove layer if already present
    if (existingLayerIndex !== -1) {
      this.removeLayer(layer);
    }
    // Add layer depending on type
    if (UtilitiesService.layerContainsResourceType(layer, ResourceType.WMS)) {
      // Add a WMS layer to map
      this.csWMSService.addLayer(layer, param);
      this.cacheLayerModelList(layer, existingLayerIndex);
    } else if (UtilitiesService.layerContainsResourceType(layer, ResourceType.WMTS)) {
      // Add a WMTS layer to map
      this.csWMTSService.addLayer(layer);
      this.cacheLayerModelList(layer, existingLayerIndex);
    } else if (UtilitiesService.layerContainsResourceType(layer, ResourceType.IRIS)) {
      // Add an IRIS layer
      this.csIrisService.addLayer(layer, param);
      this.cacheLayerModelList(layer, existingLayerIndex);
    } else if (UtilitiesService.layerContainsResourceType(layer, ResourceType.VMF)) {
      // Add a GeoJSON layer to map
      this.csVMFService.addLayer(layer, param);
      this.cacheLayerModelList(layer, existingLayerIndex);
    } else if (UtilitiesService.layerContainsResourceType(layer, ResourceType.KMZ)) {
      // Add a KMZ layer to map
      this.csKMLService.addLayer(layer, param);
      this.cacheLayerModelList(layer, existingLayerIndex);
    } else if (UtilitiesService.layerContainsResourceType(layer, ResourceType.KML)) {
      // Add a KML layer to map
      this.csKMLService.addLayer(layer, param);
      this.cacheLayerModelList(layer, existingLayerIndex);
    } else if (UtilitiesService.layerContainsResourceType(layer, ResourceType.GEOJSON)) {
      // Add a GeoJson layer to map
      this.csGeoJsonService.addLayer(layer, param);
      this.cacheLayerModelList(layer, existingLayerIndex);
    }
    // Stu: be sure to leave whole blocks commented out until implemented or records with these resources will
    //      fire before hitting the catch-all CSW element below which should always remain the last in the chain
    /*
    else if (UtilitiesService.layerContainsResourceType(layer, ResourceType.WFS)) {
      // Add a WFS layer to map
      // FIXME this.csWFSService.addLayer(layer, param);
      // FIXME this.layerModelList[layer.id] = layer;
      // TODO: Add to getSupportedOnlineResourceTypes() when supported
    }
    */
    /*
    else if (UtilitiesService.layerContainsResourceType(layer, ResourceType.WWW)) {
      // Add a WWW layer to map
      // FIXME this.csWWWService.addLayer(layer, param);
      // FIXME this.layerModelList[layer.id] = layer;
      // TODO: Add to getSupportedOnlineResourceTypes() when supported
    }
    */
    else if(UtilitiesService.layerContainsBboxGeographicElement(layer)) {
      if (!this.csCSWService.addLayer(layer)) {
        this.uiLayerModelService.removeUILayerModel(layer.id);
        return false;
      }
      this.cacheLayerModelList(layer, existingLayerIndex);
    } else {
      throw new Error('No Suitable service found');
    }
    if (uiLayerModel &&
        !UtilitiesService.layerContainsResourceType(layer, ResourceType.WMS) &&
        UtilitiesService.layerContainsBboxGeographicElement(layer)) {
      this.csCSWService.setLayerOpacity(layer, uiLayerModel.opacity / 100.0);
    }
    // Zoom to initialBBox if one has been set
    if (layer["geojson"]) {
      if (layer["geojson"]["bbox"]) {
        let lon1 = 0, lon2 = 0, lat1 = 0, lat2 = 0
        const bbox = layer["geojson"]["bbox"];
        let i = 0;
        for (const coord of bbox) {
          if (i == 0) {
            lon1 = parseFloat(coord[0]);
            lat1 = parseFloat(coord[1]);
          } else {
            lon2 = parseFloat(coord[0]);
            lat2 = parseFloat(coord[1]);
          }
          i = i + 1;
        }
        const bboxDataset = Rectangle.fromDegrees(lon1, lat1, lon2, lat2);
        this.map.getCameraService().cameraFlyTo({ destination: bboxDataset });
      }
    }
    return true;
  }

  /**
   * Add new layer to layer model list
   * @param layer layer
   */
  private cacheLayerModelList(layer: LayerModel, insertionIndex = -1) {
    const existingLayerIndex = this.layerModelList.findIndex(l => l.id === layer.id);
    if (existingLayerIndex !== -1) {
      this.layerModelList[existingLayerIndex] = layer;
    } else if (insertionIndex >= 0) {
      this.layerModelList.splice(Math.min(insertionIndex, this.layerModelList.length), 0, layer);
    } else {
      this.layerModelList.push(layer);
    }
    this.addLayerSubject.next(layer);
  }

  /**
   *  In the event we have custom layer that is handled outside olMapService, we will want to register that layer here so that
   *  it can be handled by the clicked event handler.
   *  this is to support custom layer renderer such as iris that uses kml
   */
  public appendToLayerModelList(layer: LayerModel) {
    this.cacheLayerModelList(layer);
  }

  /**
   * Remove layer from map
   * @param layer the layer to remove from the map
   */
  public removeLayer(layer: LayerModel): void {
    this.csMapObject.removeLayerById(layer.id);
    this.manageStateService.removeLayer(layer.id);
    if (UtilitiesService.layerContainsResourceType(layer, ResourceType.WMS)) {
      this.csWMSService.rmLayer(layer);
    } else if (UtilitiesService.layerContainsResourceType(layer, ResourceType.WMTS)) {
      this.csWMTSService.rmLayer(layer);
    } else if (UtilitiesService.layerContainsResourceType(layer, ResourceType.IRIS)) {
      this.csIrisService.rmLayer(layer);
    } else if (UtilitiesService.layerContainsResourceType(layer, ResourceType.VMF)) {
      this.csVMFService.rmLayer(layer);
    } else if (UtilitiesService.layerContainsResourceType(layer, ResourceType.KML)) {
      this.csKMLService.rmLayer(layer);
    } else if (UtilitiesService.layerContainsResourceType(layer, ResourceType.KMZ)) {
      this.csKMLService.rmLayer(layer);
    } else if (UtilitiesService.layerContainsResourceType(layer, ResourceType.GEOJSON)) {
      this.csGeoJsonService.rmLayer(layer);
    } else if (UtilitiesService.layerContainsBboxGeographicElement(layer)) {
      this.csCSWService.rmLayer(layer);
    } else {
      this.csWMSService.rmLayer(layer);
    }
    this.layerModelList = this.layerModelList.filter(l => l.id !== layer.id);
  }

  /**
   * Remove a layer by its ID
   * @param layerId the layer ID
   */
  removeLayerById(layerId: string) {
    const layer = this.layerModelList.find(l => l.id === layerId);
    if (layer) {
      this.removeLayer(layer);
    }
  }

  /**
   * Retrieve the layer model given an id string
   * @param layerId layer's id string
   */
  public getLayerModel(layerId: string): LayerModel | undefined {
    return this.layerModelList.find(layer => layer.id === layerId);
  }

  /**
   * Check if the layer denoted by layerId has been added to the map
   * @param layerId the ID of the layer to check for
   */
  public layerExists(layerId: string): boolean {
    return (this.layerModelList.find(layer => layer.id === layerId) !== undefined);
  }

  /**
   * Find which layer (if any) contains the given Cesium.Entity
   * @param entity the Cesium.Entity
   * @returns the LayerModel containing the Cesium
   */
  public getLayerForEntity(entity: Entity): LayerModel | null {
    for (const layer of this.layerModelList) {
      for (const csLayer of layer.csLayers) {
        /*
        if (csLayer instanceof PointPrimitiveCollection) {
          console.log("getLayerForEntity(PointPrimitiveCollection).csLayer = ", csLayer);
          // if the csLayer is a PointPrimitiveCollection then compare entity to layer.JsonDoc.features
          // this works, but not very efficient - might go back to setting layerId in the properties
          if (layer.jsonDoc) {
            if (layer.jsonDoc.features) {
              let i = 0;
              let entityFnd: boolean = false;
              while ((i < layer.jsonDoc.features.length) && (!entityFnd)) {
                if (layer.jsonDoc.features[i].properties === entity) {
                  console.log("getLayerForEntity(PointPrimitiveCollection).i = ",i);
                  entityFnd = true;
                }
                i++;
              }
              if (entityFnd) {
                  console.log("getLayerForEntity(PointPrimitiveCollection - entityFnd).layer = ",layer);
                return layer;
              }
            }
          }
        }
        */
        if (csLayer.entities) {
          if (csLayer.entities && csLayer.entities.values.indexOf(entity) !== -1) {
            return layer;
          }
        }
      }
      // this gets set in cs-geojson.service - addLayer()
      // i.e. feature.properties._layerId = layer.id;
      if ((entity as any)._layerId && layer.id === (entity as any)._layerId) {
        return layer;
      }
    }
    return null;
  }

  /**
   * Set the opacity of a layer
   * @param layerId the ID of the layer to change opacity
   * @param opacity the value of opacity between 0.0 and 1.0
   */
  public setLayerOpacity(layer: LayerModel, opacity: number) {
    if (this.layerExists(layer.id)) {
      if (UtilitiesService.layerContainsResourceType(layer, ResourceType.WMS) ||
          UtilitiesService.layerContainsResourceType(layer, ResourceType.WMTS)) {
        this.csWMSService.setLayerOpacity(layer, opacity);
      } else if (UtilitiesService.layerContainsBboxGeographicElement(layer)) {
        this.csCSWService.setLayerOpacity(layer, opacity);
      }
    }
  }

  /**
   * Test whether a layer supports opacity, currently we only support WMS and
   * anything added as a CSW bbox
   *
   * @param layer the layer
   * @returns true if a layer supports opacity, false otherwise
   */
  public layerHasOpacity(layer: LayerModel): boolean {
    if (this.layerExists(layer.id)) {
      if (UtilitiesService.layerContainsResourceType(layer, ResourceType.WMS) ||
        UtilitiesService.layerContainsBboxGeographicElement(layer)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Retrieve the active layer list
   */
  public getLayerModelList(): Array<LayerModel> {
    return this.layerModelList;
  }

  public getAddLayerSubject(): Subject<LayerModel> {
    return this.addLayerSubject;
  }

  /**
   * Fit the map to the extent that is provided
   * @param extent An array of numbers representing an extent: [minx, miny, maxx, maxy]
   */
  public fitView(extent: [number, number, number, number]): void {
    const northWest = UtilitiesService.coordinates3857To4326(extent[0], extent[1]);
    const northEast = UtilitiesService.coordinates3857To4326(extent[2], extent[1]);
    const southEast = UtilitiesService.coordinates3857To4326(extent[2], extent[3]);
    const southWest = UtilitiesService.coordinates3857To4326(extent[0], extent[3]);
    const extentPoly = this.getViewer().entities.add({
      polygon: {
        hierarchy: Cesium.Cartesian3.fromDegreesArray([
          northWest[0], northWest[1],
          northEast[0], northEast[1],
          southEast[0], southEast[1],
          southWest[0], southWest[1]
        ]),
        height: 0,
        material: new Cesium.Color(128, 128, 128, 0.25),
        outline: true,
        outlineColor: Cesium.Color.BLACK
      }
    });
    // Leave the highlight for 2 seconds after zooming, then remove
    this.getViewer().zoomTo(extentPoly).then(() => {
      setTimeout(() => {
        this.getViewer().entities.remove(extentPoly);
      }, 2000);
    });
  }

  /**
   * Zoom the map in one level
   */
  public zoomMapIn(): void {
    // FIXME this.csMapObject.zoomIn();
  }

  /**
   * Zoom the map out one level
   */
  public zoomMapOut(): void {
    // FIXME this.csMapObject.zoomOut();
  }

  /**
   * DrawBound
   * @returns a observable object that triggers an event when the user have completed the task
   */
  public drawBound(): RectangleEditorObservable {
    return this.csMapObject.drawBox();
  }

  /**
   * Switch to fallback provider for base layers
   */
  private switchToFallbackProvider() {
    const viewer = this.getViewer();

    // Remove all imagery layers to stop the broken provider from trying to load
    viewer.imageryLayers.removeAll();

    // Switch to National Map directly using fromUrl
    ArcGisMapServerImageryProvider.fromUrl(
      'https://services.ga.gov.au/gis/rest/services/NationalBaseMap/MapServer'
    ).then((provider) => {
      viewer.imageryLayers.addImageryProvider(provider);
      console.log('Switched to National Map fallback');
    }).catch((error) => {
      console.error('Failed to load National Map fallback:', error);
      // Last resort is OSM
      const osmProvider = new OpenStreetMapImageryProvider({
        url: 'https://tile.openstreetmap.org/'
      });
      viewer.imageryLayers.addImageryProvider(osmProvider);
      console.log('Switched to OSM fallback');
    });
  }

  /**
   * Initialize the basemap layers with error handling.
   * - If the provider can't fetch metadata (readyPromise rejects) -> fallback
   * - If provider is "ready" but fails to return any level-0 tile quickly -> fallback
   * - After the first tile succeeds, ignore later tile errors.
   */
  public initializeBasemapLayers() {
    const viewer = this.getViewer();

    // Try to confirm at least one level-0 tile quickly
    const probeFirstTile = async (provider: any, timeoutMs = 1500): Promise<boolean> => {
      const withTimeout = <T>(p: Promise<T>) =>
        new Promise<T>((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('tile probe timeout')), timeoutMs);
          p.then(v => { clearTimeout(t); resolve(v); })
            .catch(e => {
              clearTimeout(t);
              reject(e instanceof Error ? e : new Error(String(e)));
            });
        });

      // Some providers may throw synchronously if level/coords invalid – wrap each call
      const probes: Promise<any>[] = [];
      try { probes.push(withTimeout(provider.requestImage(0, 0, 0))); } catch { }
      try { probes.push(withTimeout(provider.requestImage(1, 0, 0))); } catch { }
      if (probes.length === 0) return false;

      const results = await Promise.allSettled(probes);
      // Succeed only if any probe fulfilled with a renderable image
      return results.some(r => {
        if (r.status !== 'fulfilled' || !r.value) return false;
        const img: any = (r as any).value;
        if (typeof HTMLImageElement !== 'undefined' && img instanceof HTMLImageElement) {
          return (img.naturalWidth ?? 0) > 0 && (img.naturalHeight ?? 0) > 0;
        }
        if (typeof img?.width === 'number' && typeof img?.height === 'number') {
          return img.width > 0 && img.height > 0; // ImageBitmap/Canvas-like
        }
        return true;
      });
    };

    // Attach init-only guard to a base layer provider
    const attachInitGuard = (layer: Cesium.ImageryLayer | undefined) => {
      const provider: any = layer?.imageryProvider;
      if (!provider) return;

      let firstTileConfirmed = false;

      const bailToFallback = () => {
        if (firstTileConfirmed) return;
        try { provider.errorEvent?.removeEventListener(onError); } catch { }
        this.switchToFallbackProvider();
      };

      const onError = (_err: any) => {
        // Before first tile success, treat errors as init failure
        if (!firstTileConfirmed) bailToFallback();
      };

      provider.errorEvent?.addEventListener(onError);

      const onReady = async () => {
        try {
          const ok = await probeFirstTile(provider, 1200);
          if (ok) {
            firstTileConfirmed = true;
            try { provider.errorEvent?.removeEventListener(onError); } catch { }
          } else {
            bailToFallback();
          }
        } catch {
          bailToFallback();
        }
      };

      if (provider.ready) {
        // Already ready – probe on next tick
        setTimeout(() => void onReady(), 0);
      } else if (provider.readyPromise && typeof provider.readyPromise.then === 'function') {
        provider.readyPromise.then(onReady).catch(() => bailToFallback());
      } else {
        // No readiness signal – treat as failure
        bailToFallback();
      }
    };

    // Existing base layer at startup
    if (viewer.imageryLayers.length > 0) {
      const base0 = viewer.imageryLayers.get(0);
      attachInitGuard(base0);
    }

    // When a new layer is added at index 0, attach the guard
    viewer.imageryLayers.layerAdded.addEventListener((layer: Cesium.ImageryLayer, index: number) => {
      if (index === 0) attachInitGuard(layer);
    });

    // If base layer is removed and nothing replaces it shortly, fail to fallback
    viewer.imageryLayers.layerRemoved.addEventListener((_layer: any, index: any) => {
      if (index === 0) {
        setTimeout(() => {
          if (viewer.imageryLayers.length === 0) this.switchToFallbackProvider();
        }, 0);
      }
    });

    // If nothing shows up at startup fall back
    setTimeout(() => {
      if (viewer.imageryLayers.length === 0) this.switchToFallbackProvider();
    }, 1500);
  }

  /**
   * Create a list of base maps from the environment file
   */
  public createBaseMapLayers(): any[] {
    const baseMapLayers: any[] = [];
    for (const layer of this.env.baseMapLayers) {
      if (layer.layerType === 'OSM') {
        baseMapLayers.push(
          new ProviderViewModel({
            name: layer.viewValue,
            iconUrl: buildModuleUrl('Widgets/Images/ImageryProviders/openStreetMap.png'),
            tooltip: layer.tooltip,
            creationFunction() {
              try {
                return new OpenStreetMapImageryProvider({
                  url: 'https://tile.openstreetmap.org/',
                });
              } catch (err) {
                console.error('Failed to create OSM imagery provider:', err);
                return ArcGisMapServerImageryProvider.fromUrl('https://services.ga.gov.au/gis/rest/services/NationalBaseMap/MapServer');
              }
            },
          })
        );
      } else if (layer.layerType === 'GA') {
        baseMapLayers.push(
          new ProviderViewModel({
            name: layer.viewValue,
            iconUrl: 'extension/images/ImageryProviders/nationalMap.png',
            tooltip: layer.tooltip,
            creationFunction: async () => {
              try {
                return await ArcGisMapServerImageryProvider.fromUrl(
                  'https://services.ga.gov.au/gis/rest/services/NationalBaseMap/MapServer'
                );
              } catch (err) {
                console.error('Failed to create National Map imagery provider:', err);
                return new OpenStreetMapImageryProvider({
                  url: 'https://tile.openstreetmap.org/',
                });
              }
            }
          })
        );
      } else if (layer.layerType === 'Bing' && this.env.hasOwnProperty('bingMapsKey') &&
        this.env.bingMapsKey.trim() && this.env.bingMapsKey !== 'Bing_Maps_Key') {
        let bingMapsStyle = BingMapsStyle.AERIAL;
        let bingMapsIcon = '';
        switch (layer.value) {
          case 'Aerial':
            bingMapsStyle = BingMapsStyle.AERIAL;
            bingMapsIcon = 'bingAerial.png';
            break;
          case 'AerialWithLabels':
            bingMapsStyle = BingMapsStyle.AERIAL_WITH_LABELS;
            bingMapsIcon = 'bingAerialLabels.png';
            break;
          case 'Road':
          default:
            bingMapsStyle = BingMapsStyle.ROAD;
            bingMapsIcon = 'bingRoads.png';
            break;
        }
        baseMapLayers.push(
          new Cesium.ProviderViewModel({
            name: layer.viewValue,
            iconUrl: buildModuleUrl('Widgets/Images/ImageryProviders/' + bingMapsIcon),
            tooltip: layer.tooltip,
            creationFunction: async () => {
              try {
                return await Cesium.BingMapsImageryProvider.fromUrl(
                  'https://dev.virtualearth.net',
                  {
                    key: this.env.bingMapsKey,
                    mapStyle: bingMapsStyle,
                  }
                )
              } catch (err) {
                console.error('Failed to create Bing imagery provider:', err);
                return ArcGisMapServerImageryProvider.fromUrl('https://services.ga.gov.au/gis/rest/services/NationalBaseMap/MapServer');
              }
            }
          }));
      } else if (layer.layerType === 'ESRI') {
        const esriUrl =
          'https://services.arcgisonline.com/ArcGIS/rest/services/' + layer.value + '/MapServer';
        let esriIcon = '';
        switch (layer.value) {
          case 'World_Imagery':
            esriIcon = 'ArcGisMapServiceWorldImagery.png';
            break;
          case 'NatGeo_World_Map':
            esriIcon = 'ArcGisMapServiceWorldOcean.png';
            break;
          case 'World_Street_Map':
            // There is no ESRI street map icon image, use Bing instead
            esriIcon = 'bingRoads.png';
            break;
          // No provided icon
          case 'World_Terrain_Base':
            esriIcon = 'esriWorldTerrainBase.png';
            break;
          case 'World_Topo_Map':
            esriIcon = 'esriWorldTopoMap.png';
            break;
          // Only shows internal borders
          case 'Reference/World_Boundaries_and_Places':
            esriIcon = 'esriWorldBoundariesAndPlaces.png';
            break;
          case 'Canvas/World_Dark_Gray_Base':
            esriIcon = 'esriWorldDarkGrayBase.png';
            break;
          case 'Canvas/World_Light_Gray_Base':
            esriIcon = 'esriWorldLightGrayBase.png';
            break;
        }
        baseMapLayers.push(
          new Cesium.ProviderViewModel({
            name: layer.viewValue,
            iconUrl: Cesium.buildModuleUrl('Widgets/Images/ImageryProviders/' + esriIcon),
            tooltip: layer.tooltip,
            creationFunction: async () => {
              try {
                return await ArcGisMapServerImageryProvider.fromUrl(esriUrl);
              } catch (err) {
                console.error('Failed to create ESRI imagery provider:', err);
                return ArcGisMapServerImageryProvider.fromUrl('https://services.ga.gov.au/gis/rest/services/NationalBaseMap/MapServer');
              }
            }
          })
        );
      }
    }
    return baseMapLayers;
  }

  /**
   * Set the direction of the split pane that the specified layer is to appear in
   * @param layer the layer to appear in the left, right or both split panes
   * @param splitDirection the direction the layer is to appear in (ImageryLayerSplitDirection.[LEFT|RIGHT|NONE])
   */
  public setLayerSplitDirection(layer: LayerModel, splitDirection: SplitDirection) {
    layer.splitDirection = splitDirection;
    const viewer = this.map.getCesiumViewer();
    for (const cesiumLayer of layer.csLayers) {
      const layerIndex = viewer.imageryLayers.indexOf(cesiumLayer);
      const imageryLayer = viewer.imageryLayers.get(layerIndex);
      if (imageryLayer !== undefined) {
        imageryLayer.splitDirection = splitDirection;
      }
    }
  }

  /**
   * Is the map split shown?
   */
  public getSplitMapShown(): boolean {
    return this.splitMapShown;
  }

  /**
   * Set whether the map split is shown
   * @param splitMapShown set the map split shown to this value
   */
  public setSplitMapShown(splitMapShown: boolean) {
    this.splitMapShown = splitMapShown;
  }

  /**
   * Retrieve the index of the layer within the layerModelList. That is, the list of top-level layers,
   * not the csLayers that comprise a top-level layer.
   * @param layerId the ID of the layer
   * @returns th eindex of the layer within the layerModelList, or -1 if the layer cannot be found
   */
  public getLayerIndex(layerId: string): number {
    const layerModel = this.layerModelList.find(l => l.id === layerId);
    if (layerModel) {
      return this.layerModelList.indexOf(layerModel);
    }
    return -1;
  }

  /**
   * Get a list of array inices for a LayerModel's csLayers within the Viewer's ImageryLayerCollection
   * @param layer the layer
   * @returns an array of integers representing the indices of the various csLayers in the ImageryLayerCollection
   */
  private getCsLayerPositionsForLayer(layer: LayerModel): number[] {
    const layerIndices: number[] = [];
    if (layer) {
      const imageryCollection: ImageryLayerCollection = this.getViewer().imageryLayers;
      for (const csLayer of layer.csLayers) {
        const idx = imageryCollection.indexOf(csLayer);
        if (idx !== -1) {
          layerIndices.push(idx);
        }
      }
      // Not sure if sorting is necessary, but will ensure top and bottom positions are easily identifiable
      layerIndices.sort((a, b) => {
        return a - b;
      });
    }
    return layerIndices;
  }

  /**
   * Move layer a layer to specific position in the layersModelList
   *
   * @param fromIndex from index within the layersModelList. Note that this may contain multiple imagery layers (LayerModel.csLayers).
   * @param toIndex to index within the layersModelList. Note that this may contain multiple imagery layers (LayerModel.csLayers).
   */
  public moveLayer(fromIndex: number, toIndex: number) {
    const fromLayer = this.layerModelList[fromIndex];
    const toLayer = this.layerModelList[toIndex];
    // Move layer in layerModelList
    this.layerModelList.splice(toIndex, 0, this.layerModelList.splice(fromIndex, 1)[0]);
    // Move Cesium layers
    const fromCesiumLayerIndices: number[] = this.getCsLayerPositionsForLayer(fromLayer);
    const toCesiumLayerIndices: number[] = this.getCsLayerPositionsForLayer(toLayer);
    const imageryCollection: ImageryLayerCollection = this.getViewer().imageryLayers;
    // If fromIndex greater, lower the layer, else raise
    if (fromIndex > toIndex) {
      const layerPositionsToMove = fromCesiumLayerIndices[0] - toCesiumLayerIndices[0];
      for (const i of fromCesiumLayerIndices) {
        const layerToMove = imageryCollection.get(i);
        for (let j = 0; j < layerPositionsToMove; j++) {
          imageryCollection.lower(layerToMove);
        }
      }
    } else {
      const layerPositionsToMove = toCesiumLayerIndices[toCesiumLayerIndices.length - 1] -
        fromCesiumLayerIndices[fromCesiumLayerIndices.length - 1];
      for (let i = fromCesiumLayerIndices.length - 1; i >= 0; i--) {
        const layerToMove = imageryCollection.get(fromCesiumLayerIndices[i]);
        for (let j = 0; j < layerPositionsToMove; j++) {
          imageryCollection.raise(layerToMove);
        }
      }
    }
  }

  /**
   * Set the current base map layer by name
   *
   * @param baseMapLayer the name of the base map layer
   */
  public setBaseMapLayer(baseMapLayer: string) {
    const basemap = this.getViewer().baseLayerPicker.viewModel.imageryProviderViewModels.find((ipvm: any) => ipvm.name === baseMapLayer);
    if (basemap) {
      this.getViewer().baseLayerPicker.viewModel.selectedImagery = basemap;
    }
  }

}
